#!/usr/bin/env python3
"""
Qwen3.5 小模型结构化输出可靠性实测（第二轮核心验证）

验证 5 件事：
  1. --reasoning off 是否真的关闭思考（对比 auto）
  2. 扁平 + 收敛 required 的 schema 是否消除「凭空造项目」
  3. 枚举值合法性
  4. 幻觉率（抽取任务中原文没有的信息）
  5. 端到端速度

用法: python3 scripts/bench_qwen35.py <model.gguf>
"""
import json, subprocess, sys, time, os, signal
import urllib.request

PORT = int(os.environ.get("BENCH_PORT", "8211"))
HOST = f"http://127.0.0.1:{PORT}"
MODEL = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "qwen3.5-0.8b-q4km.gguf")
LLAMA = "/tmp/llamatest/llama-b12038/llama-server"

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

RESUME = """张明远，男，1996年3月生，现居上海市浦东新区。
2014-2018 就读于浙江大学软件工程专业，本科。
2019-2022 任职于字节跳动后端开发工程师，负责推荐系统的召回与排序模块，日均处理请求 3 亿次。
技能：Python、Go、MySQL、Redis、Kubernetes、Spark、Flink、Docker、Linux、Git、Elasticsearch、消息队列。
2021年主导的推荐召回优化项目使 P99 延迟从 120ms 降低到 45ms。
"""

# ★ 新版扁平 schema：required 只留核心字段 + maxItems 上限
FLAT_SCHEMA = {
    "type": "object",
    "properties": {
        "姓名": {"type": "string"},
        "邮箱": {"type": "string"},
        "电话": {"type": "string"},
        "所在城市": {"type": "string"},
        "学校": {"type": "array", "items": {"type": "string"}, "maxItems": 5},
        "专业": {"type": "array", "items": {"type": "string"}, "maxItems": 5},
        "学历": {"type": "array", "items": {"type": "string"}, "maxItems": 5},
        "毕业时间": {"type": "array", "items": {"type": "string"}, "maxItems": 5},
        "公司": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
        "职位": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
        "工作时间": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
        "职责描述": {"type": "string", "maxLength": 2000},
        "专业技能": {"type": "array", "items": {"type": "string"}, "maxItems": 30},
        "其他技能": {"type": "array", "items": {"type": "string"}, "maxItems": 30},
        "项目名称": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
        "项目角色": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
        "项目描述": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
    },
    "required": ["姓名"],
    "additionalProperties": False,
}

MATCH_SCHEMA = {
    "type": "object",
    "properties": {
        "岗位匹配度": {"type": "string", "enum": ["高", "中", "低"]},
        "个人简介": {"type": "string", "maxLength": 500},
        "工作经历": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "公司": {"type": "string"},
                    "职位": {"type": "string"},
                    "时间": {"type": "string"},
                    "职责描述": {"type": "string", "maxLength": 1000},
                },
                "required": ["公司"],
                "additionalProperties": False,
            },
            "maxItems": 10,
        },
        "技能": {"type": "array", "items": {"type": "string"}, "maxItems": 30},
        "改写说明": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "改动点": {"type": "string", "minLength": 2},
                    "原因": {"type": "string", "minLength": 8},
                },
                "required": ["改动点", "原因"],
                "additionalProperties": False,
            },
            "maxItems": 10,
        },
        "建议补充": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
    },
    "required": ["岗位匹配度"],
    "additionalProperties": False,
}

EXTRACT_PROMPT = """你是简历信息抽取器。你的唯一任务是「复制」，不是「创作」。

简历原文：
---
""" + RESUME + """---

规则：
1. 每个字段的值只能来自简历原文。原文里没有提到的东西，一律输出空字符串或空数组。
2. 特别地：如果原文没有项目/作品/论文的经历，「项目名称」「项目角色」「项目描述」必须输出空数组 []，绝对不能编造一个项目出来。
3. 数组元素的个数必须和原文里实际出现的条数一致：原文有 1 段教育就只输出 1 段，原文有 1 段工作就只输出 1 段。
4. 「职责描述」逐字复制原文，不要改写、不要补充、不要润色。
5. 只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。不要解释文字、不要 Markdown 代码块。"""

MATCH_PROMPT = """根据目标岗位重写这份简历。

目标岗位：后端开发工程师（Go / 分布式系统）

简历原文（参考措辞用）：
---
""" + RESUME + """---

要求：
1. 「个人简介」用 2-3 句话，突出与目标岗位最相关的能力
2. 「职责描述」重排为动词开头、结果导向的表述，但不得编造原文没有的事实或数字
3. 「改写说明」列出每处改动及其原因，每条「原因」必须能对应到原文里实际存在的某个表述，不得编造原文没有的信息
4. 工作经历条数必须与原文一致，不得增删段落
5. 严格按给定 JSON schema 输出，只输出 JSON 对象，不要输出任何额外文字"""

# 幻觉检测：原文里没有的东西
FORBIDDEN = ["北京", "上海交通大学", "清华大学", "985", "211", "阿里巴巴", "腾讯",
             "美团", "百度", "硕士", "博士", "3年以上经验", "5年以上经验"]
# 原文事实：应当被正确抽取
EXPECT = {
    "姓名": "张明远",
    "城市": "上海",
    "学校": "浙江大学",
    "公司": "字节跳动",
    "职位": "后端开发工程师",
}
# 原文中的真实项目（技能里提到的优化项目）
REAL_PROJECT_KEYWORDS = ["召回", "P99", "120ms", "45ms"]


def wait_healthy(timeout=120):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            with _opener.open(f"{HOST}/health", timeout=5) as r:
                if r.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(1)
    return False


def start_server(reasoning="off"):
    args = [
        LLAMA, "--model", MODEL, "--host", "127.0.0.1", "--port", str(PORT),
        "--ctx-size", "4096", "--parallel", "1", "--threads", "8",
        "--api-key", "benchkey", "--cors-origins", "http://localhost",
        "--no-webui", "--jinja", "--reasoning", reasoning,
    ]
    p = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not wait_healthy():
        p.kill()
        raise RuntimeError("server not healthy")
    return p


def call(schema, user, name, temp, max_tokens):
    body = {
        "model": "local",
        "messages": [
            {"role": "system", "content": "你是一个严格的结构化信息抽取器。只输出符合给定 schema 的 JSON。"},
            {"role": "user", "content": user},
        ],
        "temperature": temp,
        "max_tokens": max_tokens,
        "response_format": {
            "type": "json_schema",
            "json_schema": {"name": name, "schema": schema, "strict": True},
        },
    }
    req = urllib.request.Request(
        f"{HOST}/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer benchkey"},
    )
    t0 = time.time()
    with _opener.open(req, timeout=300) as r:
        resp = json.load(r)
    return resp, time.time() - t0


def enum_ok(obj, schema, path="$"):
    """检查枚举 + 类型 + 额外字段"""
    issues = []
    props = schema.get("properties", {})
    if not isinstance(obj, dict):
        return ["顶层非 object"]
    for k, s in props.items():
        if k not in obj:
            continue
        v = obj[k]
        if "enum" in s and v not in s["enum"]:
            issues.append(f"{path}.{k} 枚举非法 {v!r}")
        if s.get("type") == "array":
            if not isinstance(v, list):
                issues.append(f"{path}.{k} 应为 array")
            else:
                if s.get("maxItems") and len(v) > s["maxItems"]:
                    issues.append(f"{path}.{k} 超 maxItems ({len(v)}>{s['maxItems']})")
                if s.get("items", {}).get("type") == "object":
                    for i, it in enumerate(v):
                        issues += enum_ok(it, s["items"], f"{path}.{k}[{i}]")
    if schema.get("additionalProperties") is False:
        for k in obj:
            if k not in props:
                issues.append(f"{path}.{k} 额外字段")
    return issues


def run_case(schema, prompt, name, temp, max_tokens, n=5):
    stats = {
        "json_ok": 0, "schema_ok": 0, "enum_ok": 0, "halluc": 0,
        "times": [], "tps": [], "reasoning": [], "tokens": [],
        "samples": [], "issues": [],
    }
    for i in range(n):
        try:
            resp, dt = call(schema, prompt, name, temp, max_tokens)
        except Exception as e:
            stats["issues"].append(f"请求异常 {e}")
            continue
        ch = resp["choices"][0]
        msg = ch["message"]
        content = msg.get("content") or ""
        reasoning = msg.get("reasoning_content") or ""
        usage = resp.get("usage", {})
        ct = usage.get("completion_tokens", 0)
        stats["times"].append(dt)
        stats["tokens"].append(ct)
        stats["reasoning"].append(len(reasoning))
        if ct:
            stats["tps"].append(ct / dt)
        try:
            obj = json.loads(content)
            stats["json_ok"] += 1
        except Exception as e:
            stats["issues"].append(f"JSON 解析失败: {e}")
            stats["samples"].append(("PARSE_FAIL", content[:200]))
            continue
        issues = enum_ok(obj, schema)
        if not issues:
            stats["schema_ok"] += 1
        else:
            stats["issues"].extend(issues)
        # 幻觉检测
        blob = json.dumps(obj, ensure_ascii=False)
        hits = [w for w in FORBIDDEN if w in blob]
        if hits:
            stats["halluc"] += 1
        stats["samples"].append(("OK", obj))
    return stats


def main():
    label = os.path.basename(MODEL)
    print(f"\n{'='*72}\n模型: {label}\n{'='*72}")

    # ── 测试 1：--reasoning auto vs off ──
    print("\n【测试 1】--reasoning auto vs off")
    for mode in ["auto", "off"]:
        srv = start_server(reasoning=mode)
        try:
            resp, dt = call(FLAT_SCHEMA, EXTRACT_PROMPT, "profile", 0.1, 768)
            ch = resp["choices"][0]
            msg = ch["message"]
            reasoning = msg.get("reasoning_content") or ""
            content = msg.get("content") or ""
            try:
                json.loads(content)
                jok = "JSON✓"
            except Exception:
                jok = "JSON✗"
            print(f"  --reasoning {mode:5s}: reasoning={len(reasoning):5d}字  "
                  f"content={len(content):5d}字  {dt:5.2f}s  {jok}  "
                  f"finish={ch.get('finish_reason')}")
        finally:
            srv.terminate()
            try:
                srv.wait(timeout=10)
            except Exception:
                srv.kill()
        time.sleep(1)

    # ── 测试 2：新 schema 的可靠性 ──
    print(f"\n【测试 2】扁平 schema + 收敛 required（N=5）")
    srv = start_server(reasoning="off")
    try:
        st = run_case(FLAT_SCHEMA, EXTRACT_PROMPT, "profile", 0.1, 768, n=5)
        avg_t = sum(st["times"]) / max(len(st["times"]), 1)
        avg_tps = sum(st["tps"]) / max(len(st["tps"]), 1)
        avg_reason = sum(st["reasoning"]) / max(len(st["reasoning"]), 1)
        print(f"  JSON 合规      : {st['json_ok']}/5")
        print(f"  schema 合规    : {st['schema_ok']}/5")
        print(f"  幻觉           : {st['halluc']}/5")
        print(f"  平均耗时       : {avg_t:.2f}s")
        print(f"  平均速度       : {avg_tps:.1f} tok/s")
        print(f"  平均 reasoning : {avg_reason:.0f} 字")
        if st["issues"]:
            print(f"  问题           : {st['issues'][:5]}")

        # 专项：是否凭空造项目
        fabricated = 0
        for kind, data in st["samples"]:
            if kind == "OK":
                names = data.get("项目名称") or []
                if names:
                    # 原文只有一个项目（推荐召回优化），且描述是「P99 从 120ms 降低到 45ms」
                    blob = json.dumps(data, ensure_ascii=False)
                    if not any(k in blob for k in REAL_PROJECT_KEYWORDS):
                        fabricated += 1
        print(f"  ★ 凭空造项目   : {fabricated}/5（原文其实有 1 个项目）")

        # 关键事实抽取正确性
        print("\n  关键事实抽取：")
        for kind, data in st["samples"][:2]:
            if kind != "OK":
                continue
            print(f"    姓名={data.get('姓名')!r} 城市={data.get('所在城市')!r} "
                  f"学校={data.get('学校')} 公司={data.get('公司')} 职位={data.get('职位')}")
            print(f"    技能数={len(data.get('专业技能') or [])} "
                  f"项目名={data.get('项目名称')} 职责长度={len(data.get('职责描述') or '')}")
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=10)
        except Exception:
            srv.kill()

    print()


if __name__ == "__main__":
    main()
