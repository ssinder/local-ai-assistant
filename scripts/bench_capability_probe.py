#!/usr/bin/env python3
"""
能力探针：绕开 schema / prompt 模板 / JSON 约束，直接问模型最原始的问题。

★ 为什么要单独做这个：
  跨模型对比里 MiniCPM5-2B 的结构化字段几乎全空，但「职责描述」却能整段照抄。
  这有两种可能：
    (a) 模型没有抽取能力，只能做段落复制
    (b) 模型有能力，但在本项目的 prompt/schema 组合下没被引导出来

  两者对项目的含义完全相反：(a) 换模型；(b) 改 prompt。
  所以必须用「最裸的问题」来分离这两个解释。

  探针设计（每题只看答案里有没有正确的实体）：
    Q1 问单个字段  —— 最简指令，看它能不能定位
    Q2 问一段话里的所有信息 —— 看它能不能一次列出多个
    Q3 给出行式文本 —— 看它能不能对齐到字段
"""
import argparse, json, os, subprocess, sys, time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bench_cross_model import LLAMA, start_server, norm

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

RESUME_B = """李文静，女，1993年7月生，现居成都市武侯区。
2012-2016 就读于四川大学会计学专业，本科。
2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。
"""

RESUME_C = """王浩然，男，1998年11月生，现居广州市天河区。
2016-2020 就读于中山大学临床医学专业，硕士。
2020-2023 任职于广州市第一人民医院住院医师。
项目名称：社区慢病管理随访系统
负责设计并实现随访系统架构，开发 Spring Boot 服务与 MySQL 数据层，日均服务患者 2000 人次。
"""

PROBES = [
    ("Q1a-单个字段", RESUME_B,
     "上面这段简历中，李文静就读的学校是哪所大学？只回答学校名称。",
     ["四川大学"]),
    ("Q1b-单个字段", RESUME_B,
     "上面这段简历中，李文静的学历是什么？只回答学历。",
     ["本科"]),
    ("Q1c-单个字段", RESUME_B,
     "上面这段简历中，李文静在哪家公司工作、担任什么职位？只回答公司和职位。",
     ["成都某公司", "出纳"]),
    ("Q2-一次列出", RESUME_B,
     "请从上面这段简历中列出：李文静的学校、专业、学历、毕业时间、公司、职位、工作时间。逐条列出，不要遗漏。",
     ["四川大学", "会计学专业", "本科", "2016", "成都某公司", "出纳", "2017-2020"]),
    ("Q3-行式对齐", RESUME_C,
     """上面这段简历中包含「项目名称」这一行。请提取这一行的项目名称，以及这行所属的学校名称。分别回答「项目名称：」和「学校：」两个问题。""",
     ["社区慢病管理随访系统", "中山大学"]),
]


def ask(host, prompt, max_tokens, temp):
    body = {"model": "local", "messages": [
        {"role": "user", "content": prompt}],
        "temperature": temp, "max_tokens": max_tokens}
    req = urllib.request.Request(f"{host}/v1/chat/completions",
                                 data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json",
                                          "Authorization": "Bearer k"})
    with _opener.open(req, timeout=600) as r:
        resp = json.load(r)
    return resp["choices"][0]["message"].get("content") or ""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", required=True)
    ap.add_argument("--port", type=int, default=8350)
    ap.add_argument("--temp", type=float, default=0.1)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    models = [m.strip() for m in args.models.split(",") if m.strip()]
    all_res = []
    for model in models:
        print(f"\n{'='*76}\n能力探针: {os.path.basename(model)}\n{'='*76}", flush=True)
        srv = start_server(model, args.port)
        host = f"http://127.0.0.1:{args.port}"
        res = {"model": model, "probes": []}
        try:
            for name, resume, q, expects in PROBES:
                ans = ask(host, resume + "\n" + q, 512, args.temp)
                hit = [e for e in expects if norm(e) in norm(ans)]
                ok = len(hit) == len(expects)
                mark = "✓" if ok else ("△" if hit else "✗")
                print(f"  {mark} {name}: 命中 {len(hit)}/{len(expects)}  答案={ans.strip()[:150]!r}",
                      flush=True)
                res["probes"].append({"name": name, "question": q, "answer": ans,
                                      "expects": expects, "hit": hit, "ok": ok})
        finally:
            srv.kill()
            time.sleep(2)
        n_ok = sum(1 for p in res["probes"] if p["ok"])
        print(f"  ▸ 探针全过 {n_ok}/{len(res['probes'])}", flush=True)
        res["summary"] = {"n_ok": n_ok, "n": len(res["probes"])}
        all_res.append(res)

    if args.out:
        with open(args.out, "w") as f:
            json.dump(all_res, f, ensure_ascii=False, indent=1)
        print(f"\n结果已写入 {args.out}")


if __name__ == "__main__":
    main()
