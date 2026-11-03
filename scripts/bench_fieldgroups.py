#!/usr/bin/env python3
"""
字段分组实验：验证「整段塌陷」能否靠拆分字段组消除。

★ 背景（第四轮实测）：
  MiniCPM5-2B 在 12 字段一次性抽取时，出现「整段字段塌陷」——
  学校/专业/学历/公司/职位/工作时间 同时变成 []，
  而姓名/所在城市/职责描述 正常。且同一份简历 4 次采样里
  有时全塌、有时全对（简历C: s0 塌、s1~s3 好）→ 是**稳定性问题**，
  不是能力上限（能力探针已证明它能列全：Q2 命中 6/7）。

★ 本实验要回答的问题：
  把 12 个字段拆成 K 组分别抽取，塌陷率是否下降？
  —— 若下降，说明塌陷与「单次生成承担的字段数/结构复杂度」相关，
     工程上用「分组多调用 + 脚本合并」就能救回来，
     这正好落在本项目「固定脚本流程 + AI 模型」的混合架构里。

用法：
  python3 scripts/bench_fieldgroups.py --models a.gguf --groups 1,2,3,4
"""
import argparse, json, os, re, subprocess, sys, time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bench_cross_model import (LLAMA, RESUMES, EXPECT, LENIENT, PROMPT,
                              norm, render_field_notes, build_prompt,
                              start_server)

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

ALL_FIELDS = ["姓名", "所在城市", "学校", "专业", "学历", "毕业时间",
              "公司", "职位", "工作时间", "职责描述", "专业技能", "项目名称"]

# 按语义分组：每组内部字段高度相关、原文里位置相邻
GROUPS_2 = [["姓名", "所在城市"], ["学校", "专业", "学历", "毕业时间"],
            ["公司", "职位", "工作时间", "职责描述"], ["专业技能", "项目名称"]]
GROUPS_3 = [["姓名", "所在城市"], ["学校", "专业", "学历", "毕业时间"],
            ["公司", "职位", "工作时间", "职责描述", "专业技能", "项目名称"]]
GROUPS_4 = [["姓名"], ["所在城市"], ["学校", "专业", "学历", "毕业时间"],
            ["公司", "职位", "工作时间", "职责描述", "专业技能", "项目名称"]]


def get_groups(n):
    return {1: [ALL_FIELDS], 2: GROUPS_2, 3: GROUPS_3, 4: GROUPS_4}[n]


def subset_schema(schema, fields):
    s = json.loads(json.dumps(schema))
    s["properties"] = {k: v for k, v in s["properties"].items() if k in fields}
    s["required"] = [k for k in s.get("required", []) if k in fields]
    return s


def extract_json(text):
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
    return resp, time.time() - t0


def check_field(rk, field, got, exp):
    if isinstance(exp, list):
        if not isinstance(got, list):
            return False
        g = sorted(norm(x) for x in got)
        e = sorted(norm(x) for x in exp)
        if g == e:
            return True
        for alt in LENIENT.get((rk, field), []):
            if g == sorted(norm(x) for x in alt):
                return True
        return False
    if norm(got) == norm(exp):
        return True
    for c in LENIENT.get((rk, field), []):
        if isinstance(c, str) and norm(got) == norm(c):
            return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", required=True)
    ap.add_argument("--groups", default="1,2,3,4")
    ap.add_argument("--n", type=int, default=4)
    ap.add_argument("--port", type=int, default=8370)
    ap.add_argument("--max-tokens", type=int, default=1024)
    ap.add_argument("--temp", type=float, default=0.1)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    base = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                       "..", "app", "scenarios", "resume-rewrite",
                                       "schemas", "profile.json")))
    base.pop("$schema", None)

    models = [m.strip() for m in args.models.split(",") if m.strip()]
    gnums = [int(x) for x in args.groups.split(",")]
    all_res = []
    for model in models:
        print(f"\n{'#'*78}\n# 模型: {os.path.basename(model)}\n{'#'*78}", flush=True)
        srv = start_server(model, args.port)
        host = f"http://127.0.0.1:{args.port}"
        res = {"model": model, "by_groups": {}}
        try:
            for gn in gnums:
                groups = get_groups(gn)
                res["by_groups"][gn] = {}
                print(f"\n  ── 拆成 {gn} 组抽取 ──", flush=True)
                tot_hit = tot_all = 0
                t_all = []
                for rk, resume in RESUMES.items():
                    hits = 0
                    nfields = 0
                    group_ok = []
                    t0 = time.time()
                    for grp in groups:
                        sch = subset_schema(base, grp)
                        prompt = build_prompt(resume, sch)
                        g_hit = g_tot = 0
                        for _ in range(args.n):
                            resp, dt = call(host, sch, prompt, args.max_tokens, args.temp)
                            t_all.append(dt)
                            content = resp["choices"][0]["message"].get("content") or ""
                            obj = extract_json(content)
                            if obj is None:
                                continue
                            for f in grp:
                                g_tot += 1
                                if check_field(rk, f, obj.get(f), EXPECT[rk][f]):
                                    g_hit += 1
                        hits += g_hit
                        nfields += g_tot
                        group_ok.append((g_hit, g_tot))
                    tot_hit += hits
                    tot_all += nfields
                    dt_res = time.time() - t0
                    detail = " | ".join(f"{h}/{t}" for h, t in group_ok)
                    print(f"    简历{rk}: {hits}/{nfields}  组内命中[{detail}]  耗时 {dt_res:.1f}s",
                          flush=True)
                    res["by_groups"][gn][rk] = {"hit": hits, "n_fields": nfields,
                                               "groups": group_ok}
                print(f"    ▸ {gn} 组汇总: {tot_hit}/{tot_all} ({tot_hit/max(tot_all,1)*100:.1f}%)",
                      flush=True)
                res["by_groups"][gn]["summary"] = {
                    "hit": tot_hit, "n_fields": tot_all,
                    "pct": round(tot_hit / max(tot_all, 1) * 100, 1),
                    "avg_call_s": round(sum(t_all) / max(len(t_all), 1), 2)}
        finally:
            srv.kill()
            time.sleep(2)
        all_res.append(res)

    if args.out:
        with open(args.out, "w") as f:
            json.dump(all_res, f, ensure_ascii=False, indent=1)
        print(f"\n结果已写入 {args.out}")


if __name__ == "__main__":
    main()
