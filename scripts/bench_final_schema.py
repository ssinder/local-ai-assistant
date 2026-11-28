#!/usr/bin/env python3
"""
最终验证：用项目里真实的 schema 文件跑 0.8B
（不再用脚本内的副本，确保验证的是要交付的 schema）
"""
import json, subprocess, sys, time, os
import urllib.request

PORT = 8219
HOST = f"http://127.0.0.1:{PORT}"
MODEL = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "qwen3.5-0.8b-q4km.gguf")
LLAMA = "/tmp/llamatest/llama-b12038/llama-server"
ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "app", "scenarios", "resume-rewrite")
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

ONLY_A = ["张明远","上海","浦东","浙江大学","字节跳动","Kubernetes","MySQL","Flink",
          "Elasticsearch","推荐","P99","120ms","45ms","软件工程","后端开发"]
ONLY_B = ["李文静","成都","武侯","四川大学","会计","出纳","资金收付","账务登记"]
NEVER = ["清华大学","北京大学","上海交通大学","复旦大学","985","211","阿里巴巴","腾讯",
         "美团","百度","京东","华为","硕士","博士","MBA","3 年以上经验","5 年以上经验"]

PROFILE_SCHEMA = json.load(open(f"{ROOT}/schemas/profile.json"))

def wait_healthy(t=120):
    t0=time.time()
    while time.time()-t0<t:
        try:
            with _opener.open(f"{HOST}/health",timeout=5) as r:
                if r.status==200: return True
        except Exception: pass
        time.sleep(1)
    return False

def start():
    args=[LLAMA,"--model",MODEL,"--host","127.0.0.1","--port",str(PORT),
          "--ctx-size","4096","--parallel","1","--threads","8",
          "--api-key","k","--cors-origins","http://localhost",
          "--no-webui","--jinja","--reasoning","off"]
    p=subprocess.Popen(args,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    if not wait_healthy():
        p.kill(); raise RuntimeError("not healthy")
    return p

def call(schema, prompt, max_tokens=1536, temp=0.1):
    body={"model":"local","messages":[
        {"role":"system","content":"你是一个严格的结构化信息抽取器。只输出符合给定 schema 的 JSON。"},
        {"role":"user","content":prompt}],
        "temperature":temp,"max_tokens":max_tokens,
        "response_format":{"type":"json_schema","json_schema":{"name":"profile","schema":schema,"strict":True}}}
    req=urllib.request.Request(f"{HOST}/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type":"application/json","Authorization":"Bearer k"})
    t0=time.time()
    with _opener.open(req,timeout=300) as r:
        return json.load(r), time.time()-t0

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

def evaluate(resume, other, n=6):
    r={"json":0,"cross":0,"never":0,"time":[],"samples":[],"missing":[],"countbad":0}
    for _ in range(n):
        resp,dt=call(PROFILE_SCHEMA, PROMPT.replace("{RESUME}",resume))
        ch=resp["choices"][0]; msg=ch["message"]
        content=msg.get("content") or ""
        r["time"].append(dt)
        try:
            obj=json.loads(content); r["json"]+=1
        except Exception:
            r["missing"].append("JSON失败"); continue
        blob=json.dumps(obj,ensure_ascii=False)
        if any(w in blob for w in other): r["cross"]+=1
        if any(w in blob for w in NEVER): r["never"]+=1
        # 必填字段缺失
        miss=[f for f in PROFILE_SCHEMA["required"] if f not in obj]
        if miss: r["missing"].append(f"缺字段{miss}")
        # 条数一致性
        for f,exp in [("学校",1),("公司",1),("职位",1)]:
            v=obj.get(f)
            if isinstance(v,list) and len(v)!=exp:
                r["countbad"]+=1; break
        r["samples"].append(obj)
    return r

srv=start()
try:
    for rname, resume, other in [("简历A(有项目,1教育1工作1项目)", RESUME_A, ONLY_B),
                                   ("简历B(无项目,1教育1工作0项目)", RESUME_B, ONLY_A)]:
        r=evaluate(resume, other)
        avg=sum(r["time"])/max(len(r["time"]),1)
        print(f"\n{'='*68}\n{rname}\n{'='*68}")
        print(f"  JSON 合规     : {r['json']}/6")
        print(f"  交叉幻觉      : {r['cross']}/6   (不应出现另一份简历的内容)")
        print(f"  通用幻觉      : {r['never']}/6   (虚构的公司/学历/年限)")
        print(f"  必填字段缺失  : {len(r['missing'])}/6  {r['missing'][:3]}")
        print(f"  条数不一致    : {r['countbad']}/6")
        print(f"  平均耗时      : {avg:.2f}s")
        if r["samples"]:
            print(f"\n  样本输出：")
            print(f"    {json.dumps(r['samples'][0],ensure_ascii=False,indent=2)}")
finally:
    srv.terminate()
    try: srv.wait(timeout=10)
    except Exception: srv.kill()
