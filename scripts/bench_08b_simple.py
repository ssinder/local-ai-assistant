#!/usr/bin/env python3
"""
0.8B 结构化抽取能力边界实测。

要回答的问题：0.8B 是不是「完全不能用」，还是「只能做简单任务」？

假设：0.8B 的失败（过度复制、字段混淆）来自
  (a) schema 字段太多（12 个），认知负荷超限
  (b) description 太长（每条 30-60 字），指令跟随能力不足

对照实验：
  S1  极简 schema（3 字段）+ 无 description
  S2  极简 schema（3 字段）+ 短 description（每条 ≤15 字）
  S3  完整 schema（12 字段）+ 无 description
  S4  完整 schema（12 字段）+ 完整 description

若 S1/S2 显著优于 S3/S4 → 0.8B 可用于「单目标、少字段」场景
若 S1/S2 也差       → 0.8B 不适合结构化抽取，应下调到更简单的定位
"""
import argparse, json, os, re, subprocess, time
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

SIMPLE_SCHEMA = {
    "type": "object",
    "properties": {
        "姓名": {"type": "string", "description": "姓名。"},
        "公司": {"type": "array", "items": {"type": "string"}, "maxItems": 5,
                "description": "公司名。"},
        "专业技能": {"type": "array", "items": {"type": "string"}, "maxItems": 30,
                     "description": "技能名。"},
    },
    "required": ["姓名", "公司", "专业技能"],
    "additionalProperties": False,
}

EXPECT_SIMPLE = {
    "姓名": "张明远",
    "公司": ["字节跳动"],
    "专业技能": ["Python", "Go", "MySQL", "Redis", "Kubernetes", "Spark",
                 "Flink", "Docker", "Linux", "Git", "Elasticsearch", "消息队列"],
}

# 无 description 的完整 schema
FULL_NODESC = {
    "type": "object",
    "properties": {
        "姓名": {"type": "string"},
        "所在城市": {"type": "string"},
        "学校": {"type": "array", "items": {"type": "string"}, "maxItems": 5},
        "专业": {"type": "array", "items": {"type": "string"}, "maxItems": 5},
        "学历": {"type": "array", "items": {"type": "string"}, "maxItems": 3},
        "毕业时间": {"type": "array", "items": {"type": "string"}, "maxItems": 5},
        "公司": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
        "职位": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
        "工作时间": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
        "职责描述": {"type": "string", "maxLength": 2000},
        "专业技能": {"type": "array", "items": {"type": "string"}, "maxItems": 30},
        "项目名称": {"type": "array", "items": {"type": "string"}, "maxItems": 10},
    },
    "required": ["姓名", "所在城市", "学校", "专业", "学历", "毕业时间",
                 "公司", "职位", "工作时间", "职责描述", "专业技能", "项目名称"],
    "additionalProperties": False,
}

PROMPT_SIMPLE = """从简历里抽取信息。只复制原文，不创作。

简历原文：
---
{RESUME}
---

规则：
1. 只填原文里出现过的信息，原文没写的填空字符串或空数组。
2. 数组个数和原文条数一致。
3. 只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。不要解释文字。"""


def norm(s):
    return re.sub(r"\s+", "", str(s or "")).rstrip("。.；;，,")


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
        raise RuntimeError("not healthy")
    return p


def call(host, schema, prompt, max_tokens, temp):
    body = {"model": "local", "messages": [
        {"role": "system", "content": "你是一个严格的结构化信息抽取器。只输出 JSON。"},
        {"role": "user", "content": prompt}],
        "temperature": temp, "max_tokens": max_tokens,
        "response_format": {"type": "json_schema", "json_schema": {
            "name": "result", "schema": schema, "strict": True}}}
    req = urllib.request.Request(f"{host}/v1/chat/completions",
                                 data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json",
                                          "Authorization": "Bearer k"})
    t0 = time.time()
    with _opener.open(req, timeout=600) as r:
        return json.load(r), time.time() - t0


def render_notes(schema):
    lines = []
    for name, spec in schema.get("properties", {}).items():
        t = spec.get("type")
        label = "字符串数组" if t == "array" else "字符串"
        desc = (spec.get("description") or "").strip()
        lines.append(f"- {name}（{label}）" + (f"：{desc}" if desc else ""))
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--port", type=int, default=8260)
    ap.add_argument("--n", type=int, default=6)
    ap.add_argument("--max-tokens", type=int, default=1024)
    ap.add_argument("--temp", type=float, default=0.1)
    args = ap.parse_args()

    model = os.path.abspath(args.model)
    host = f"http://127.0.0.1:{args.port}"
    full_desc = json.load(open(f"{ROOT}/schemas/profile.json"))

    cases = [
        ("S1", SIMPLE_SCHEMA, False, "极简3字段 / 无说明"),
        ("S2", SIMPLE_SCHEMA, True, "极简3字段 / 短说明"),
        ("S3", FULL_NODESC, False, "完整12字段 / 无说明"),
        ("S4", full_desc, True, "完整12字段 / 完整说明"),
    ]

    print(f"模型 : {model}")
    print(f"参数 : n={args.n} temp={args.temp} max_tokens={args.max_tokens}\n")

    srv = start_server(model, args.port)
    try:
        for key, schema, inject, label in cases:
            prompt = PROMPT_SIMPLE.replace("{RESUME}", RESUME_A)
            if inject:
                prompt = (prompt + "\n\n字段说明（每个字段填什么）：\n"
                          + render_notes(schema)
                          + "\n\n只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。")
            hit = {f: 0 for f in EXPECT_SIMPLE}
            bad = {f: [] for f in EXPECT_SIMPLE}
            json_ok = 0
            times = []
            extra_ok = 0
            for _ in range(args.n):
                resp, dt = call(host, schema, prompt, args.max_tokens, args.temp)
                times.append(dt)
                content = resp["choices"][0]["message"].get("content") or ""
                try:
                    obj = json.loads(content)
                    json_ok += 1
                except Exception:
                    continue
                for f, exp in EXPECT_SIMPLE.items():
                    got = obj.get(f)
                    if isinstance(exp, list):
                        g = [norm(x) for x in (got or []) if isinstance(got, list)]
                        e = [norm(x) for x in exp]
                        if g == e:
                            hit[f] += 1
                        else:
                            bad[f].append(f"实际{g[:3]}")
                    else:
                        if norm(got) == norm(exp):
                            hit[f] += 1
                        else:
                            bad[f].append(f"实际「{got}」")
                # 检查是否有多余字段（过度复制的信号）
                extra = set(obj.keys()) - set(schema["properties"].keys())
                if not extra:
                    extra_ok += 1

            avg = sum(times) / max(len(times), 1)
            perfect = sum(1 for k in hit if hit[k] == args.n)
            print(f"【{key}】{label}")
            print(f"    JSON {json_ok}/{args.n}   字段全对 {perfect}/{len(hit)}   "
                  f"无多余字段 {extra_ok}/{args.n}   平均 {avg:.2f}s")
            for f in hit:
                mark = "✓" if hit[f] == args.n else ("○" if hit[f] == 0 else "△")
                note = "" if hit[f] == args.n else f"  {bad[f][:1]}"
                print(f"      {mark} {f:<10} {hit[f]}/{args.n}{note}")
            print()
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=15)
        except Exception:
            srv.kill()


if __name__ == "__main__":
    main()
