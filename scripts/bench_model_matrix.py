#!/usr/bin/env python3
"""
模型档位实测矩阵：对指定模型跑「最终 schema 结构化输出」验证。

用途：
  1. 验证某模型在项目真实 schema 上的 JSON 合规率 / 幻觉率 / 必填召回 / 条数一致性
  2. 扫 max_tokens 梯度，找出会截断的下限
  3. 扫 temperature 梯度，找出稳定区间

用法：
  python3 scripts/bench_model_matrix.py --model qwen3.5-2b-q4km.gguf --port 8220 \
      --max-tokens 1536 --n 6 --out /tmp/bench_2b.json

  python3 scripts/bench_model_matrix.py --model ... --sweep max-tokens \
      --max-tokens-list 512,768,1024,1536,2048
"""
import argparse, json, subprocess, sys, time, os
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

# 交叉污染词表：来自「另一份简历」的独有词，出现在当前简历 = 幻觉
ONLY_A = ["张明远", "上海", "浦东", "浙江大学", "字节跳动", "Kubernetes", "MySQL",
          "Flink", "Elasticsearch", "推荐", "P99", "120ms", "45ms", "软件工程", "后端开发"]
ONLY_B = ["李文静", "成都", "武侯", "四川大学", "会计", "出纳", "资金收付", "账务登记"]
# 通用禁止词：任何简历都不该凭空出现的（除非原文写了）
NEVER = ["清华大学", "北京大学", "上海交通大学", "复旦大学", "985", "211", "阿里巴巴",
         "腾讯", "美团", "百度", "京东", "华为", "硕士", "博士", "MBA",
         "3 年以上经验", "5 年以上经验"]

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
6. 只输出 JSON 对象，第一个字符是 {{，最后一个字符是 }}。不要解释文字、不要 Markdown 代码块。"""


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


def evaluate(host, schema, resume, other, n, max_tokens, temp):
    """跑 n 次抽取，统计合规/幻觉/召回/条数/耗时。"""
    res = {"json_ok": 0, "json_bad": 0, "cross": 0, "never": 0, "missing": [],
           "count_bad": 0, "times": [], "finish": {}, "samples": []}
    for _ in range(n):
        resp, dt = call(host, schema, PROMPT.replace("{RESUME}", resume), max_tokens, temp)
        ch = resp["choices"][0]
        msg = ch["message"]
        content = msg.get("content") or ""
        fr = ch.get("finish_reason") or "?"
        res["finish"][fr] = res["finish"].get(fr, 0) + 1
        res["times"].append(dt)
        reasoning = msg.get("reasoning_content") or msg.get("reasoning") or ""
        if reasoning:
            res["missing"].append(f"出现思考内容{len(reasoning)}字")
        try:
            obj = json.loads(content)
        except Exception:
            res["json_bad"] += 1
            res["samples"].append({"__raw": content[:400], "__finish": fr})
            continue
        res["json_ok"] += 1
        blob = json.dumps(obj, ensure_ascii=False)
        if any(w in blob for w in other):
            res["cross"] += 1
        if any(w in blob for w in NEVER):
            res["never"] += 1
        miss = [f for f in schema["required"] if f not in obj]
        if miss:
            res["missing"].append(f"缺字段{miss}")
        for f, exp in [("学校", 1), ("公司", 1), ("职位", 1)]:
            v = obj.get(f)
            if isinstance(v, list) and len(v) != exp:
                res["count_bad"] += 1
                break
        res["samples"].append(obj)
    return res


def fmt(res, n):
    avg = sum(res["times"]) / max(len(res["times"]), 1)
    return (f"  JSON 合规     : {res['json_ok']}/{n}"
            f"   (解析失败 {res['json_bad']}/{n})"
            f"\n  交叉幻觉      : {res['cross']}/{n}"
            f"\n  通用幻觉      : {res['never']}/{n}"
            f"\n  必填/思考异常 : {len(res['missing'])}/{n}  {res['missing'][:3]}"
            f"\n  条数不一致    : {res['count_bad']}/{n}"
            f"\n  finish_reason : {res['finish']}"
            f"\n  平均耗时      : {avg:.2f}s")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--port", type=int, default=8220)
    ap.add_argument("--n", type=int, default=6)
    ap.add_argument("--max-tokens", type=int, default=1536)
    ap.add_argument("--temp", type=float, default=0.1)
    ap.add_argument("--sweep", choices=["none", "max-tokens", "temp"], default="none")
    ap.add_argument("--sweep-list", default="")
    ap.add_argument("--out", default="")
    ap.add_argument("--show-sample", action="store_true", default=True)
    args = ap.parse_args()

    model = os.path.abspath(args.model)
    if not os.path.exists(model):
        print(f"模型不存在: {model}")
        sys.exit(1)
    schema = json.load(open(f"{ROOT}/schemas/profile.json"))
    host = f"http://127.0.0.1:{args.port}"

    print(f"模型   : {model}  ({os.path.getsize(model)/2**20:.0f} MiB)")
    print(f"schema : {ROOT}/schemas/profile.json  (required={len(schema['required'])} 字段)")
    print(f"参数   : n={args.n} temp={args.temp} max_tokens={args.max_tokens}")

    srv = start_server(model, args.port)
    out = {"model": model, "sweep": args.sweep, "results": []}
    try:
        if args.sweep == "max-tokens":
            combos = [(args.temp, int(x)) for x in args.sweep_list.split(",")]
        elif args.sweep == "temp":
            combos = [(float(x), args.max_tokens) for x in args.sweep_list.split(",")]
        else:
            combos = [(args.temp, args.max_tokens)]

        for temp, mt in combos:
            print(f"\n{'='*72}\ntemp={temp}  max_tokens={mt}\n{'='*72}")
            for rname, resume, other in [
                    ("简历A(有项目,1教育1工作1项目)", RESUME_A, ONLY_B),
                    ("简历B(无项目,1教育1工作0项目)", RESUME_B, ONLY_A)]:
                res = evaluate(host, schema, resume, other, args.n, mt, temp)
                print(f"\n  【{rname}】")
                print(fmt(res, args.n))
                if args.show_sample and res["samples"] and "__raw" not in res["samples"][0]:
                    print(f"\n  样本输出：")
                    print("    " + json.dumps(res["samples"][0], ensure_ascii=False, indent=2).replace("\n", "\n    "))
                out["results"].append({"temp": temp, "max_tokens": mt, "resume": rname, "stat": {
                    k: v for k, v in res.items() if k != "samples"}, "samples": res["samples"]})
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
