#!/usr/bin/env python3
"""
变体 E/F：把 schema 的 description 真正注入 prompt。

背景（实测结论）：
  llama.cpp b12038 的 json_schema_to_grammar.cpp 里，`description` 出现 0 次。
  response_format=json_schema 只把 schema 转成 GBNF 语法约束，
  字段的 description 永远不会进入模型上下文。
  → schema 里写的 description 对模型是不可见的，属于「无效代码」。

修复思路：schema 仍是唯一事实来源，但由代码把 description 渲染进 prompt。
  这样写 schema 的开发者不需要在两个地方维护同一份语义。

本脚本对比：
  A  仅 schema（description 不生效）        —— 基线
  E  schema + 自动注入字段说明表
  F  schema + 自动注入字段说明表 + 精简约束（去重、避免小模型塌陷）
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
RESUME_C = """王思远，男，1995年5月生，现居杭州市西湖区。
2013-2017 就读于华中科技大学自动化专业，本科。
2018-2021 任职于阿里巴巴算法工程师，负责搜索排序模型迭代。
项目名称：广告召回排序优化项目
项目描述：主导广告召回链路重构，使 CTR 提升 12%。
技能：Python、C++、TensorFlow、Spark、SQL。
"""

RESUME_B = """李文静，女，1993年7月生，现居成都市武侯区。
2012-2016 就读于四川大学会计学专业，本科。
2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。
"""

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
    "C": {
        "姓名": "王思远",
        "所在城市": "杭州市西湖区",
        "学校": ["华中科技大学"],
        "专业": ["自动化"],
        "学历": ["本科"],
        "毕业时间": ["2017"],
        "公司": ["阿里巴巴"],
        "职位": ["算法工程师"],
        "工作时间": ["2018-2021"],
        "职责描述": "负责搜索排序模型迭代",
        "专业技能": ["Python", "C++", "TensorFlow", "Spark", "SQL"],
        "项目名称": ["广告召回排序优化项目"],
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
        # 容忍模型把「任职于X岗位，」也复制进来 —— 那是逐字复制原文，属于正确行为
        "专业技能": [],
        "项目名称": [],
    },
}

# 宽容匹配：允许模型在语义正确的前提下带少量修饰词/去修饰词
LENIENT = {
    ("A", "项目名称"): [["推荐召回优化项目", "推荐召回优化", "推荐系统召回优化项目",
                        "2021年主导的推荐召回优化项目"]],
    ("B", "专业"): [["会计学专业", "会计学"]],
    ("B", "职位"): [["出纳岗位", "出纳"]],
    ("C", "专业"): [["自动化", "自动化专业"]],
    ("C", "项目名称"): [["广告召回排序优化项目", "广告召回排序优化"]],
    ("B", "职责描述"): [["负责日常资金收付与账务登记",
                          "任职于成都某公司出纳岗位，负责日常资金收付与账务登记"]],
    ("C", "职责描述"): [["主导广告召回链路重构，使 CTR 提升 12%",
                          "主导广告召回链路重构，使 CTR 提升 12%"]],
}

PROMPT_HEAD = """你是简历信息抽取器。你的唯一任务是「复制」，不是「创作」。

简历原文：
---
{RESUME}
---
"""

PROMPT_RULES_A = """
规则：
1. 每个字段的值只能来自简历原文。原文里没有提到的东西，一律输出空字符串或空数组。
2. 特别地：如果原文没有项目/作品/论文的经历，「项目名称」必须输出空数组 []，绝对不能编造一个项目出来。
3. 数组元素的个数必须和原文里实际出现的条数一致：原文有 1 段教育就只输出 1 段，原文有 1 段工作就只输出 1 段。
4. 「职责描述」逐字复制原文，不要改写、不要补充、不要润色。
5. 每一个 schema 里定义的字段都必须出现在输出中（即使值是空字符串或空数组）。
6. 只输出 JSON 对象，第一个字符是 {{，最后一个字符是 }}。不要解释文字、不要 Markdown 代码块。"""


def schema_to_field_notes(schema):
    """把 schema 的 properties 渲染成给模型看的字段说明表。
    这是「让 description 生效」的核心：schema 仍是唯一事实来源。"""
    lines = []
    for name, spec in schema.get("properties", {}).items():
        t = spec.get("type", "any")
        if t == "array":
            t = "字符串数组"
        desc = (spec.get("description") or "").strip()
        lines.append(f"- {name}（{t}）：{desc}" if desc else f"- {name}（{t}）")
    return "\n".join(lines)


def build_prompt(variant, schema, resume):
    head = PROMPT_HEAD.replace("{RESUME}", resume)
    if variant == "A":
        return head + PROMPT_RULES_A
    notes = schema_to_field_notes(schema)
    if variant == "E":
        return (head
                + "\n你必须输出的 JSON 有以下字段，每个字段的含义和填法如下：\n"
                + notes + "\n"
                + PROMPT_RULES_A)
    if variant == "F":
        # 精简：把规则重写成更少、更明确的条目，字段说明表放在规则之后
        rules = """
规则：
1. 只复制原文，不创作。原文没写的字段填空字符串或空数组。
2. 数组个数必须与原文出现的条数一致：原文 1 段教育就只输出 1 个元素，1 段工作就只输出 1 个元素。
3. 「职责描述」逐字复制原文，不改写、不补充。
4. 原文提到「xxx项目」这类项目描述时，填进「项目名称」；原文完全没提项目时，「项目名称」输出空数组 []。
5. 下面列出的每个字段都必须出现在输出里，哪怕值是空的。
6. 只输出 JSON 对象，首字符 {，尾字符 }。不要解释文字、不要 Markdown 代码块。"""
        return (head
                + "\n" + rules + "\n\n"
                + "字段说明（每个字段填什么）：\n" + notes + "\n")
    if variant == "G":
        # G = E + 三条针对性修正：
        #  (a) 长文本字段改为「逐字复制原文片段」，避免模型自行加句号/改写
        #  (b) 「项目名称」明确：项目名 = 原文里以「项目」二字结尾或含「项目」的名词短语
        #  (c) 明确「数组元素个数 = 原文条数」，并给出反例
        rules = """
规则：
1. 只复制原文，不创作。原文没写的字段填空字符串或空数组。
2. 数组个数必须与原文出现的条数一致：原文 1 段教育就只输出 1 个元素，1 段工作就只输出 1 个元素。
3. 「职责描述」只复制原文里描述工作职责的那一段文字，不要加句号、不要加原文没有的字。
4. 「项目名称」：找出原文里所有包含「项目」二字的名词短语，填进这个数组。原文完全没有「项目」二字时，输出空数组 []。注意不要漏掉原文里提到过的项目。
5. 下面列出的每个字段都必须出现在输出里，哪怕值是空的。
6. 只输出 JSON 对象，首字符 {，尾字符 }。不要解释文字、不要 Markdown 代码块。"""
        return (head
                + "\n" + rules + "\n\n"
                + "字段说明（每个字段填什么）：\n" + notes + "\n")
    if variant == "H":
        # H = E 的 prompt，但完全不用 response_format（不施加 GBNF 约束）
        # 用途：分离「GBNF 语法约束的影响」与「模型语义能力」
        return (head
                + "\n你必须输出的 JSON 有以下字段，每个字段的含义和填法如下：\n"
                + notes + "\n"
                + PROMPT_RULES_A)
    raise ValueError(variant)


def norm(s):
    """归一化：去空白 + 去句末标点（模型常把原文句号一起复制进来，
    这属于忠实还原，不应判错）。"""
    return re.sub(r"\s+", "", str(s or "")).rstrip("。.；;，,")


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
        # 宽容候选：LENIENT 里字符串字段用单元素数组包起来
        raw = LENIENT.get((rk, field), [])
        cands: list[str] = []
        for item in raw:
            if isinstance(item, str):
                cands.append(item)
            elif isinstance(item, list):
                cands.extend(x for x in item if isinstance(x, str))
        if norm(got) in [norm(c) for c in cands]:
            return True, ""
        return False, f"实际「{got}」"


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


def call(host, schema, prompt, max_tokens, temp, use_schema=True):
    body = {"model": "local", "messages": [
        {"role": "system", "content": "你是一个严格的结构化信息抽取器。只输出符合给定 schema 的 JSON。"},
        {"role": "user", "content": prompt}],
        "temperature": temp, "max_tokens": max_tokens}
    if use_schema:
        body["response_format"] = {"type": "json_schema", "json_schema": {
            "name": "profile", "schema": schema, "strict": True}}
    req = urllib.request.Request(f"{host}/v1/chat/completions",
                                 data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json",
                                          "Authorization": "Bearer k"})
    t0 = time.time()
    with _opener.open(req, timeout=600) as r:
        return json.load(r), time.time() - t0


def run(host, schema, variant, n, max_tokens, temp):
    use_schema = variant != "H"
    field_hit = {rk: {f: 0 for f in EXPECT[rk]} for rk in EXPECT}
    field_bad = {rk: {f: [] for f in EXPECT[rk]} for rk in EXPECT}
    json_ok = {rk: 0 for rk in EXPECT}
    times = {rk: [] for rk in EXPECT}
    samples = {rk: [] for rk in EXPECT}
    for rk, resume in [("A", RESUME_A), ("B", RESUME_B), ("C", RESUME_C)]:
        for _ in range(n):
            resp, dt = call(host, schema, build_prompt(variant, schema, resume), max_tokens, temp, use_schema)
            times[rk].append(dt)
            content = resp["choices"][0]["message"].get("content") or ""
            try:
                obj = json.loads(content)
                json_ok[rk] += 1
            except Exception:
                for f in EXPECT[rk]:
                    field_bad[rk][f].append("JSON失败")
                samples[rk].append({"__raw": content[:300]})
                continue
            samples[rk].append(obj)
            for f, exp in EXPECT[rk].items():
                ok, detail = field_ok(rk, f, obj.get(f), exp)
                if ok:
                    field_hit[rk][f] += 1
                else:
                    field_bad[rk][f].append(detail)
    return {"field_hit": field_hit, "field_bad": field_bad,
            "json_ok": json_ok, "times": times, "samples": samples}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--port", type=int, default=8250)
    ap.add_argument("--n", type=int, default=4)
    ap.add_argument("--max-tokens", type=int, default=1536)
    ap.add_argument("--temp", type=float, default=0.1)
    ap.add_argument("--variants", default="A,E,F")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    model = os.path.abspath(args.model)
    schema = json.load(open(f"{ROOT}/schemas/profile.json"))
    host = f"http://127.0.0.1:{args.port}"
    keys = [k.strip() for k in args.variants.split(",") if k.strip()]

    print(f"模型 : {model} ({os.path.getsize(model)/2**20:.0f} MiB)")
    print(f"参数 : n={args.n} temp={args.temp} max_tokens={args.max_tokens}")
    print(f"变体 : {keys}")

    srv = start_server(model, args.port)
    out = {"model": model, "n": args.n, "temp": args.temp,
           "max_tokens": args.max_tokens, "variants": {}}
    try:
        for v in keys:
            r = run(host, schema, v, args.n, args.max_tokens, args.temp)
            print(f"\n{'='*74}\n变体 {v}\n{'='*74}")
            for rk in ("A", "B", "C"):
                hit = r["field_hit"][rk]
                perfect = sum(1 for k in hit if hit[k] == args.n)
                avg = sum(r["times"][rk]) / max(len(r["times"][rk]), 1)
                print(f"\n  【简历{rk}】JSON {r['json_ok'][rk]}/{args.n}   "
                      f"字段全对 {perfect}/{len(hit)}   平均 {avg:.2f}s")
                for f in hit:
                    mark = "✓" if hit[f] == args.n else ("○" if hit[f] == 0 else "△")
                    note = "" if hit[f] == args.n else f"  {r['field_bad'][rk][f][:2]}"
                    print(f"    {mark} {f:<10} {hit[f]}/{args.n}{note}")
                s = r["samples"][rk][0]
                if "__raw" not in s:
                    print(f"    样本: {json.dumps(s, ensure_ascii=False)[:300]}")
            out["variants"][v] = r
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
