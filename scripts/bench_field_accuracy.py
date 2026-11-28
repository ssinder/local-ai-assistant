#!/usr/bin/env python3
"""
字段级精确评测 + schema description 消融实验。

要回答的核心问题：
  JSON Schema 的 description 到底有没有被小模型看到？
  如果没有，小模型的结构化输出就完全依赖 prompt，schema 设计策略要改。

评测方式：不用「模糊看起来对」，而是对每个字段做精确断言
  - 字符串字段：规范化后精确相等
  - 数组字段：元素集合精确相等（含个数）
  - 额外记录「多余元素」/「缺失元素」

消融变体：
  A  full      : 带 description（当前 profile.json）
  B  nodesc    : 去掉所有 description，字段名与类型完全一致
  C  full+prompt: 带 description，且 prompt 里额外重复关键约束
  D  enum      : 用 enum 枚举约束关键数组字段（结构级硬约束）

用法：
  python3 scripts/bench_field_accuracy.py --model qwen3.5-2b-q4km.gguf --port 8230 \
      --variants A,B --n 4
"""
import argparse, copy, json, os, re, subprocess, sys, time
import urllib.request

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "app", "scenarios", "resume-rewrite")
LLAMA = "/tmp/llamatest/llama-b12038/llama-server"
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

RESUME_A = """张明远，男，1996年3月生，现居上海市浦东新区。
2014-2018 就读于浙江大学软件工程专业，本科。
2019-2022 任职于字节跳动后端开发工程师，负责推荐系统的召回与排序模块，日均处理请求 3 亿次。
技能：Python、Go、MySQL、Redis、Kubernetes、Spark、Flink、Docker、Linux、Git、Elasticsearch、消息队列。
2021年主导的推荐召回优化项目使 P99 延迟从 120ms 降低到 45ms。
"""
RESUME_B = """李文静，女，1993年7月生，现居成都市武侯区。
2012-2016 就读于四川大学会计学专业，本科。
2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。
"""

# 期望值：字符串 = 精确；数组 = 精确元素集合（顺序不计）
EXPECT = {
    "A": {
        "姓名": "张明远",
        "所在城市": "上海市浦东新区",
        "学校": ["浙江大学"],
        "专业": ["软件工程"],
        "学历": ["本科"],
        "毕业时间": ["2018"],
        "公司": ["字节跳动"],
        "职位": ["后端开发工程师"],
        "工作时间": ["2019-2022"],
        "职责描述": "负责推荐系统的召回与排序模块，日均处理请求 3 亿次",
        "专业技能": ["Python", "Go", "MySQL", "Redis", "Kubernetes", "Spark",
                     "Flink", "Docker", "Linux", "Git", "Elasticsearch", "消息队列"],
        "项目名称": ["推荐召回优化项目"],
    },
    "B": {
        "姓名": "李文静",
        "所在城市": "成都市武侯区",
        "学校": ["四川大学"],
        "专业": ["会计学专业"],
        "学历": ["本科"],
        "毕业时间": ["2016"],
        "公司": ["成都某公司"],
        "职位": ["出纳岗位"],
        "工作时间": ["2017-2020"],
        "职责描述": "负责日常资金收付与账务登记",
        "专业技能": [],
        "项目名称": [],
    },
}

# 宽容匹配：允许模型在语义正确的前提下带少量修饰词
LENIENT = {
    ("A", "项目名称"): [["推荐召回优化项目", "推荐召回优化", "推荐系统召回优化项目"]],
    ("B", "专业"): [["会计学专业", "会计学"]],
    ("B", "职位"): [["出纳岗位", "出纳"]],
}

PROMPT_BASE = """你是简历信息抽取器。你的唯一任务是「复制」，不是「创作」。

简历原文：
---
{RESUME}
---

规则：
1. 每个字段的值只能来自简历原文。原文里没有提到的东西，一律输出空字符串或空数组。
2. 特别地：如果原文没有项目/作品/论文的经历，「项目名称」必须输出空数组 []，绝对不能编造一个项目出来。
3. 数组元素的个数必须和原文里实际出现的条数一致：原文有 1 段教育就只输出 1 段，原文有 1 段工作就只输出 1 段。
4. 「职责描述」逐字复制原文，不要改写、不要补充、不要润色。
5. 每一个 schema 里定义的字段都必须出现在输出中（即使值是空字符串或空数组）。
6. 只输出 JSON 对象，第一个字符是 {{，最后一个字符是 }}。不要解释文字、不要 Markdown 代码块。"""

# 变体 C 额外加的 prompt 约束（双保险）
PROMPT_EXTRA = """
7. 「学校」数组里只放学校名称，「专业」数组里只放专业名称，「学历」数组里只放本科/硕士/博士，三者绝对不能混。
8. 原文里出现的「xxx项目」「xxx优化项目」这种描述性的项目名，也要填进「项目名称」。"""


def norm(s):
    return re.sub(r"\s+", "", str(s or ""))


def strip_desc(schema):
    s = copy.deepcopy(schema)
    for k, v in s.get("properties", {}).items():
        v.pop("description", None)
    return s


def make_enum_variant(schema):
    """D 变体：给离散取值域的字段加 enum 硬约束"""
    s = copy.deepcopy(schema)
    s["properties"]["学历"] = {
        "type": "array",
        "items": {"type": "string", "enum": ["本科", "硕士", "博士", "大专", "高中"]},
        "maxItems": 3,
        "description": s["properties"]["学历"].get("description", ""),
    }
    return s


VARIANTS = {
    "A": ("full (带 description)", lambda s: s, False),
    "B": ("nodesc (无 description)", strip_desc, False),
    "C": ("full + prompt 双保险", lambda s: s, True),
    "D": ("full + enum 约束", make_enum_variant, False),
}


def wait_healthy(host, t=180):
    t0 = time.time()
    while time.time() - t0 < t:
        try:
            with _opener.open(f"{host}/health", timeout=5) as r:
                if r.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(1)
    return False


def start_server(model, port, ctx=4096, threads=8):
    args = [LLAMA, "--model", model, "--host", "127.0.0.1", "--port", str(port),
            "--ctx-size", str(ctx), "--parallel", "1", "--threads", str(threads),
            "--api-key", "k", "--cors-origins", "http://localhost",
            "--no-webui", "--jinja", "--reasoning", "off"]
    p = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not wait_healthy(f"http://127.0.0.1:{port}"):
        p.kill()
        raise RuntimeError("llama-server not healthy")
    return p


def call(host, schema, prompt, max_tokens, temp):
    body = {"model": "local", "messages": [
        {"role": "system", "content": "你是一个严格的结构化信息抽取器。只输出符合给定 schema 的 JSON。"},
        {"role": "user", "content": prompt}],
        "temperature": temp, "max_tokens": max_tokens,
        "response_format": {"type": "json_schema", "json_schema": {
            "name": "profile", "schema": schema, "strict": True}}}
    req = urllib.request.Request(f"{host}/v1/chat/completions",
                                 data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json",
                                          "Authorization": "Bearer k"})
    t0 = time.time()
    with _opener.open(req, timeout=600) as r:
        return json.load(r), time.time() - t0


def field_ok(rk, field, got, exp):
    """返回 (ok, detail)"""
    if isinstance(exp, list):
        if not isinstance(got, list):
            return False, f"类型错({type(got).__name__})"
        g = [norm(x) for x in got]
        e = [norm(x) for x in exp]
        if g == e:
            return True, ""
        # 宽容：语义对但带修饰词
        cands = LENIENT.get((rk, field), [])
        for alt in cands:
            if sorted(g) == sorted(norm(x) for x in alt):
                return True, ""
        if len(g) != len(e):
            return False, f"个数{len(g)}≠{len(e)}"
        missing = [x for x in e if x not in g]
        extra = [x for x in g if x not in e]
        return False, f"缺{missing} 多{extra}"
    else:
        if norm(got) == norm(exp):
            return True, ""
        cands = [c for c in LENIENT.get((rk, field), []) if isinstance(c, str)]
        if norm(got) in [norm(c) for c in cands]:
            return True, ""
        return False, f"实际「{got}」"


def run_variant(host, base_schema, vkey, n, max_tokens, temp):
    label, xf, extra_prompt = VARIANTS[vkey]
    schema = xf(base_schema)
    tmpl = PROMPT_BASE + (PROMPT_EXTRA if extra_prompt else "")
    report = {}
    for rk, resume in [("A", RESUME_A), ("B", RESUME_B)]:
        field_hit = {f: 0 for f in EXPECT[rk]}
        field_bad = {f: [] for f in EXPECT[rk]}
        json_ok = 0
        times = []
        samples = []
        for _ in range(n):
            resp, dt = call(host, schema, tmpl.replace("{RESUME}", resume), max_tokens, temp)
            times.append(dt)
            content = resp["choices"][0]["message"].get("content") or ""
            try:
                obj = json.loads(content)
                json_ok += 1
            except Exception:
                for f in EXPECT[rk]:
                    field_bad[f].append("JSON失败")
                samples.append({"__raw": content[:300]})
                continue
            samples.append(obj)
            for f, exp in EXPECT[rk].items():
                ok, detail = field_ok(rk, f, obj.get(f), exp)
                if ok:
                    field_hit[f] += 1
                else:
                    field_bad[f].append(detail)
        report[rk] = {
            "json_ok": json_ok, "n": n,
            "field_hit": field_hit,
            "field_bad": field_bad,
            "avg_time": sum(times) / max(len(times), 1),
            "samples": samples,
        }
    return label, report


def print_report(vkey, label, report, n):
    print(f"\n{'='*74}")
    print(f"变体 {vkey}：{label}")
    print(f"{'='*74}")
    for rk, r in report.items():
        hit = r["field_hit"]
        total = len(hit) * n
        perfect = sum(1 for k in hit if hit[k] == n)
        print(f"\n  【简历{rk}】JSON {r['json_ok']}/{n}   "
              f"字段全对 {perfect}/{len(hit)}   平均 {r['avg_time']:.2f}s")
        for f in hit:
            mark = "✓" if hit[f] == n else ("○" if hit[f] == 0 else "△")
            note = "" if hit[f] == n else f"  {r['field_bad'][f][:2]}"
            print(f"    {mark} {f:<10} {hit[f]}/{n}{note}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--port", type=int, default=8230)
    ap.add_argument("--n", type=int, default=4)
    ap.add_argument("--max-tokens", type=int, default=1536)
    ap.add_argument("--temp", type=float, default=0.1)
    ap.add_argument("--variants", default="A,B")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    model = os.path.abspath(args.model)
    base = json.load(open(f"{ROOT}/schemas/profile.json"))
    host = f"http://127.0.0.1:{args.port}"
    keys = [k.strip() for k in args.variants.split(",") if k.strip()]

    print(f"模型 : {model} ({os.path.getsize(model)/2**20:.0f} MiB)")
    print(f"参数 : n={args.n} temp={args.temp} max_tokens={args.max_tokens}")
    print(f"变体 : {keys}")

    srv = start_server(model, args.port)
    out = {"model": model, "n": args.n, "temp": args.temp, "max_tokens": args.max_tokens, "variants": {}}
    try:
        for vkey in keys:
            label, report = run_variant(host, base, vkey, args.n, args.max_tokens, args.temp)
            print_report(vkey, label, report, args.n)
            out["variants"][vkey] = {"label": label, "report": report}
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=15)
        except Exception:
            srv.kill()

    if args.out:
        with open(args.out, "w") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
        print(f"\n完整结果已写入 {args.out}")


if __name__ == "__main__":
    main()
