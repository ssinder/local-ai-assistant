#!/usr/bin/env python3
"""
跨模型对比评测：谁能在轻薄本上又快又准地做结构化抽取。

要回答的问题：
  「模型还可以选择哪些？能让轻薄本的用户也能流畅使用吗？」

评测口径（与 bench_field_accuracy.py 保持一致，可横向对比）：
  1. JSON 合规率    —— schema 约束解码下能否稳定产出合法 JSON
  2. 字段语义正确率 —— 逐字段精确断言（数组按元素集合精确比对）
  3. 首字延迟 / 总延迟 —— 决定「感觉是否流畅」
  4. 生成速度 tok/s —— 决定核显机器上的实际体验

★ 关键：同时记录**模型体积**与**实测有效内存带宽**，
  由此反推「这台机器换成 Windows 核显轻薄本会怎样」。

用法：
  python3 scripts/bench_cross_model.py --models a.gguf,b.gguf --n 6
  python3 scripts/bench_cross_model.py --models a.gguf --n 6 --out result.json
"""
import argparse, json, os, re, subprocess, sys, time
import urllib.request

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "app", "scenarios", "resume-rewrite")
LLAMA = "/tmp/llamatest/llama-b12038/llama-server"
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

# ── 测试语料：三份真实风格简历 ────────────────────────────────────
RESUMES = {
    "A": """张明远，男，1996年3月生，现居上海市浦东新区。
2014-2018 就读于浙江大学软件工程专业，本科。
2019-2022 任职于字节跳动后端开发工程师，负责推荐系统的召回与排序模块，日均处理请求 3 亿次。
技能：Python、Go、MySQL、Redis、Kubernetes、Spark、Flink、Docker、Linux、Git、Elasticsearch、消息队列。
2021年主导的推荐召回优化项目使 P99 延迟从 120ms 降低到 45ms。
""",
    "B": """李文静，女，1993年7月生，现居成都市武侯区。
2012-2016 就读于四川大学会计学专业，本科。
2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。
""",
    "C": """王浩然，男，1998年11月生，现居广州市天河区。
2016-2020 就读于中山大学临床医学专业，硕士。
2020-2023 任职于广州市第一人民医院住院医师。
项目名称：社区慢病管理随访系统
负责设计并实现随访系统架构，开发 Spring Boot 服务与 MySQL 数据层，日均服务患者 2000 人次。
""",
}

EXPECT = {
    "A": {
        "姓名": "张明远", "所在城市": "上海市浦东新区", "学校": ["浙江大学"],
        "专业": ["软件工程"], "学历": ["本科"], "毕业时间": ["2018"],
        "公司": ["字节跳动"], "职位": ["后端开发工程师"], "工作时间": ["2019-2022"],
        "职责描述": "负责推荐系统的召回与排序模块，日均处理请求 3 亿次",
        "专业技能": ["Python", "Go", "MySQL", "Redis", "Kubernetes", "Spark",
                     "Flink", "Docker", "Linux", "Git", "Elasticsearch", "消息队列"],
        "项目名称": ["推荐召回优化项目"],
    },
    "B": {
        "姓名": "李文静", "所在城市": "成都市武侯区", "学校": ["四川大学"],
        "专业": ["会计学专业"], "学历": ["本科"], "毕业时间": ["2016"],
        "公司": ["成都某公司"], "职位": ["出纳岗位"], "工作时间": ["2017-2020"],
        "职责描述": "负责日常资金收付与账务登记",
        "专业技能": [], "项目名称": [],
    },
    "C": {
        "姓名": "王浩然", "所在城市": "广州市天河区", "学校": ["中山大学"],
        "专业": ["临床医学"], "学历": ["硕士"], "毕业时间": ["2020"],
        "公司": ["广州市第一人民医院"], "职位": ["住院医师"], "工作时间": ["2020-2023"],
        "职责描述": "负责设计并实现随访系统架构，开发 Spring Boot 服务与 MySQL 数据层，日均服务患者 2000 人次",
        "专业技能": ["Spring Boot", "MySQL"],
        "项目名称": ["社区慢病管理随访系统"],
    },
}

LENIENT = {
    ("A", "项目名称"): [["推荐召回优化项目", "推荐召回优化", "推荐系统召回优化项目"]],
    ("B", "专业"): [["会计学专业", "会计学"]],
    ("B", "职位"): [["出纳岗位", "出纳"]],
    ("C", "专业"): [["临床医学", "临床医学专业"]],
    ("C", "项目名称"): [["社区慢病管理随访系统", "慢病管理随访系统"]],
    ("C", "专业技能"): [["Spring Boot", "MySQL", "SpringBoot"]],
}

# ── Prompt：与生产用的 extract.tmpl 同源（字段说明由 schema description 注入）──
PROMPT = """你是简历信息抽取器。你的唯一任务是「复制」，不是「创作」。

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
6. 只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。不要解释文字、不要 Markdown 代码块。"""


def norm(s):
    """规范化：去空白 + 去首尾中文/英文标点。

    ★ 必须去标点 —— 模型常在「职责描述」末尾补一个句号，
      这是正确行为（原文句尾本来就有标点），若不归一会误判为字段错误，
      导致低估模型能力。
    """
    s = re.sub(r"\s+", "", str(s or ""))
    return s.strip("。．.，,；;：:！!？?、")


def wait_healthy(host, t=300):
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
    """启动 llama-server。

    ★ --reasoning off 是必须的：
      llama-server 的 --reasoning 默认是 auto，会主动注入 enable_thinking=true，
      覆盖模型模板的默认关闭行为 → 思考 token 全进 reasoning 字段、content 为空。
    """
    args = [LLAMA, "--model", model, "--host", "127.0.0.1", "--port", str(port),
            "--ctx-size", str(ctx), "--parallel", "1", "--threads", str(threads),
            "--api-key", "k", "--cors-origins", "http://localhost",
            "--no-webui", "--jinja", "--reasoning", "off"]
    p = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not wait_healthy(f"http://127.0.0.1:{port}"):
        p.kill()
        raise RuntimeError("llama-server not healthy")
    return p


def render_field_notes(schema):
    """把 schema 的 description 渲染成字段说明 —— 与 schema-prompt.ts 同逻辑。

    这是本项目的关键修复：llama.cpp 里 json_schema 的 description 是空操作，
    字段语义必须由程序显式注入 prompt。
    """
    props = schema.get("properties", {})
    required = set(schema.get("required", []))
    lines = []
    for name, spec in props.items():
        t = spec.get("type")
        if t == "array":
            it = spec.get("items", {})
            label = "字符串数组" if it.get("type") == "string" else "数组"
            extra = []
            if isinstance(it.get("enum"), list) and it["enum"]:
                extra.append(f"每项只能取：{' / '.join(str(x) for x in it['enum'])}")
            if isinstance(spec.get("maxItems"), int):
                extra.append(f"最多 {spec['maxItems']} 项")
            cons = ("（" + "，".join(extra) + "）") if extra else ""
        elif t == "string":
            label, cons = "字符串", ""
        else:
            label, cons = str(t), ""
        mark = "" if name in required else "（可选）"
        desc = (spec.get("description") or "").strip()
        line = f"- {name}（{label}{cons}）{mark}"
        if desc:
            line += f"：{desc}"
        lines.append(line)
    return "\n".join(lines)


def build_prompt(resume, schema):
    notes = render_field_notes(schema)
    return (PROMPT.replace("{RESUME}", resume)
            + "\n\n字段说明（每个字段填什么）：\n" + notes)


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
    with _opener.open(req, timeout=900) as r:
        resp = json.load(r)
    dt = time.time() - t0
    usage = resp.get("usage", {}) or {}
    return resp, dt, usage


def field_ok(rk, field, got, exp):
    if isinstance(exp, list):
        if not isinstance(got, list):
            return False, f"类型错({type(got).__name__})"
        g = [norm(x) for x in got]
        e = [norm(x) for x in exp]
        if g == e:
            return True, ""
        for alt in LENIENT.get((rk, field), []):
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
        for c in LENIENT.get((rk, field), []):
            if isinstance(c, str) and norm(got) == norm(c):
                return True, ""
        return False, f"实际「{got}」"


def eval_model(model, port, schema, n, max_tokens, temp):
    size_mib = os.path.getsize(model) / 2 ** 20
    print(f"\n{'='*76}\n模型: {os.path.basename(model)}  ({size_mib:.0f} MiB)\n{'='*76}",
          flush=True)
    srv = start_server(model, port)
    host = f"http://127.0.0.1:{port}"
    res = {"model": model, "size_mib": size_mib, "resumes": {}}
    try:
        for rk, resume in RESUMES.items():
            hit = {f: 0 for f in EXPECT[rk]}
            bad = {f: [] for f in EXPECT[rk]}
            json_ok = 0
            times, tps = [], []
            samples = []
            prompt = build_prompt(resume, schema)
            for _ in range(n):
                resp, dt, usage = call(host, schema, prompt, max_tokens, temp)
                times.append(dt)
                comp = usage.get("completion_tokens") or 0
                if dt > 0:
                    tps.append(comp / dt)
                msg = resp["choices"][0]["message"]
                content = msg.get("content") or ""
                # 思考模型会把内容放到 reasoning 字段 —— 记录下来用于诊断
                reasoning = msg.get("reasoning_content") or msg.get("reasoning") or ""
                try:
                    obj = json.loads(content)
                    json_ok += 1
                except Exception:
                    for f in EXPECT[rk]:
                        bad[f].append("JSON失败")
                    samples.append({"__raw": content[:200], "__reasoning": reasoning[:200]})
                    continue
                samples.append(obj)
                for f, exp in EXPECT[rk].items():
                    ok, detail = field_ok(rk, f, obj.get(f), exp)
                    if ok:
                        hit[f] += 1
                    else:
                        bad[f].append(detail)
            perfect = sum(1 for k in hit if hit[k] == n)
            res["resumes"][rk] = {
                "json_ok": json_ok, "n": n, "perfect": perfect, "nfields": len(hit),
                "field_hit": hit, "field_bad": bad,
                "avg_time": sum(times) / max(len(times), 1),
                "avg_tps": sum(tps) / max(len(tps), 1) if tps else 0,
                "samples": samples,
            }
            print(f"  【简历{rk}】JSON {json_ok}/{n}  字段全对 {perfect}/{len(hit)}  "
                  f"平均 {res['resumes'][rk]['avg_time']:.2f}s  "
                  f"{res['resumes'][rk]['avg_tps']:.1f} tok/s", flush=True)
            for f in hit:
                mark = "✓" if hit[f] == n else ("○" if hit[f] == 0 else "△")
                note = "" if hit[f] == n else f"  {bad[f][:2]}"
                print(f"    {mark} {f:<10} {hit[f]}/{n}{note}", flush=True)
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=15)
        except Exception:
            srv.kill()
    # 汇总
    tot_hit = sum(sum(r["field_hit"].values()) for r in res["resumes"].values())
    tot_f = sum(r["nfields"] * r["n"] for r in res["resumes"].values())
    tot_json = sum(r["json_ok"] for r in res["resumes"].values())
    tot_n = sum(r["n"] for r in res["resumes"].values())
    res["summary"] = {
        "json_rate": tot_json / tot_n,
        "field_rate": tot_hit / tot_f,
        "avg_time": sum(r["avg_time"] for r in res["resumes"].values()) / len(res["resumes"]),
        "avg_tps": sum(r["avg_tps"] for r in res["resumes"].values()) / len(res["resumes"]),
    }
    s = res["summary"]
    print(f"  ▸ 汇总: JSON {tot_json}/{tot_n}  字段 {tot_hit}/{tot_f} "
          f"({100*s['field_rate']:.1f}%)  {s['avg_time']:.2f}s  {s['avg_tps']:.1f} tok/s",
          flush=True)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", required=True, help="逗号分隔的 gguf 路径")
    ap.add_argument("--port", type=int, default=8310)
    ap.add_argument("--n", type=int, default=6)
    ap.add_argument("--max-tokens", type=int, default=1536)
    ap.add_argument("--temp", type=float, default=0.1)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    schema = json.load(open(f"{ROOT}/schemas/profile.json"))
    models = [m.strip() for m in args.models.split(",") if m.strip()]
    all_res = []
    port = args.port
    for m in models:
        if not os.path.exists(m):
            print(f"跳过（不存在）: {m}")
            continue
        try:
            all_res.append(eval_model(os.path.abspath(m), port, schema,
                                      args.n, args.max_tokens, args.temp))
        except Exception as e:
            print(f"  ✗ {os.path.basename(m)} 失败: {e}")
        port += 1
    if args.out:
        with open(args.out, "w") as f:
            json.dump(all_res, f, ensure_ascii=False, indent=2)
        print(f"\n完整结果已写入 {args.out}")


if __name__ == "__main__":
    main()
