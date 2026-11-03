#!/usr/bin/env python3
"""
对照实验：同一模型、同一 prompt，去掉 response_format 的 GBNF 约束，
看字段正确率是否变化。

★ 为什么必须做这个实验：
  MiniCPM5-2B 在带 json_schema 约束时，简历B 的「学校/专业/学历/公司/职位/
  工作时间」六个字段**整段塌陷为 []**，而简历A 的同类字段却全对。
  这种「同一 schema、同类字段、时对时错」的塌陷不像能力上限，更像
  **约束解码与该模型的不兼容**（GBNF 在每一步强制「必须输出字符串」，
  而模型内部想输出 []，两者在采样器里博弈，导致数组被提前闭合）。

  判定方法：
    约束组 vs 自由组 的字段正确率差值
    → 差值大 ⇒ 是约束兼容问题（工程可解：改 prompt 或换格式）
    → 差值小 ⇒ 是模型能力上限（不可解，只能换模型）
"""
import argparse, json, os, re, subprocess, sys, time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bench_cross_model import (LLAMA, RESUMES, EXPECT, LENIENT, PROMPT,
                              norm, render_field_notes, build_prompt,
                              start_server, wait_healthy)

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def call_free(host, prompt, max_tokens, temp):
    """不带 response_format —— 让模型自由输出 JSON。"""
    body = {"model": "local", "messages": [
        {"role": "system", "content": "你是一个严格的结构化信息抽取器。只输出符合给定 schema 的 JSON。"},
        {"role": "user", "content": prompt}],
        "temperature": temp, "max_tokens": max_tokens}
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


def extract_json(text):
    """从自由文本里抠出 JSON 对象。"""
    if not text:
        return None
    t = text.strip()
    if t.startswith("```"):
        t = re.sub(r"^```[a-zA-Z]*\n?", "", t)
        t = re.sub(r"\n?```\s*$", "", t)
    i, j = t.find("{"), t.rfind("}")
    if i < 0 or j < 0:
        return None
    try:
        return json.loads(t[i:j + 1])
    except Exception:
        return None


def check(rk, obj):
    """逐字段断言，返回 (命中数, 总字段数, 失败明细)。"""
    hit, tot, bad = 0, 0, {}
    for f, exp in EXPECT[rk].items():
        tot += 1
        got = obj.get(f)
        exp_list = exp if isinstance(exp, list) else [exp]
        got_list = got if isinstance(got, list) else [got]
        g = [norm(x) for x in got_list]
        e = [norm(x) for x in exp_list]
        ok = (sorted(g) == sorted(e))
        if not ok:
            for alt in LENIENT.get((rk, f), []):
                if sorted(g) == sorted(norm(x) for x in alt):
                    ok = True
                    break
        if ok:
            hit += 1
        else:
            bad[f] = {"got": got, "want": exp}
    return hit, tot, bad


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", required=True)
    ap.add_argument("--n", type=int, default=4)
    ap.add_argument("--port", type=int, default=8340)
    ap.add_argument("--max-tokens", type=int, default=1536)
    ap.add_argument("--temp", type=float, default=0.1)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    schema = json.load(open(
        os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     "..", "app", "scenarios", "resume-rewrite",
                     "schemas", "profile.json")))
    schema.pop("$schema", None)

    models = [m.strip() for m in args.models.split(",") if m.strip()]
    all_res = []
    for model in models:
        print(f"\n{'='*76}\n自由输出组（无 GBNF 约束）: {os.path.basename(model)}\n{'='*76}",
              flush=True)
        srv = start_server(model, args.port)
        host = f"http://127.0.0.1:{args.port}"
        res = {"model": model, "resumes": {}}
        try:
            for rk, resume in RESUMES.items():
                prompt = build_prompt(resume, schema)
                hits, tot, samples = 0, 0, []
                fails = {}
                for _ in range(args.n):
                    resp, dt, usage = call_free(host, prompt, args.max_tokens, args.temp)
                    content = resp["choices"][0]["message"].get("content") or ""
                    obj = extract_json(content)
                    if obj is None:
                        samples.append({"_parse_error": content[:400]})
                        continue
                    h, t, b = check(rk, obj)
                    hits += h
                    tot += t
                    samples.append(obj)
                    for k, v in b.items():
                        fails.setdefault(k, []).append(v)
                res["resumes"][rk] = {"hit": hits, "n_fields": tot, "samples": samples,
                                      "fails": fails}
                print(f"  【简历{rk}】字段全对 {hits}/{tot}", flush=True)
                for k, vs in fails.items():
                    print(f"    ✗ {k}: 期望 {vs[0]['want']!r}  实得 {vs[0]['got']!r}", flush=True)
        finally:
            srv.kill()
            time.sleep(2)
        th = sum(r["hit"] for r in res["resumes"].values())
        tt = sum(r["n_fields"] for r in res["resumes"].values())
        print(f"  ▸ 汇总: 字段 {th}/{tt} ({th/max(tt,1)*100:.1f}%)", flush=True)
        res["summary"] = {"hit": th, "n_fields": tt}
        all_res.append(res)

    if args.out:
        with open(args.out, "w") as f:
            json.dump(all_res, f, ensure_ascii=False, indent=1)
        print(f"\n结果已写入 {args.out}")


if __name__ == "__main__":
    main()
