#!/usr/bin/env python3
"""
0.8B 最终验证：修正幻觉检测器误报后的准确评测

上一轮实验的幻觉检测器有 bug：
  FORBIDDEN 列表里混入了原文本来就有的词（字节跳动/Kubernetes/Python/推荐/P99/项目），
  导致「有项目简历」4/4 报幻觉。这是检测器误报，不是模型幻觉。

修正方案：幻觉判定必须相对于「当前这份简历」——
  1. 用另一份简历的独有词作为 forbidden（交叉污染检测）
  2. 结构断言（条数、数组长度）
"""
import json, subprocess, sys, time, os
import urllib.request

PORT = 8217
HOST = f"http://127.0.0.1:{PORT}"
MODEL = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "qwen3.5-0.8b-q4km.gguf")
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

# ★ 交叉污染检测：只含「另一份简历特有」的词
ONLY_A = ["张明远", "上海", "浦东", "浙江大学", "字节跳动", "Kubernetes", "MySQL",
          "Flink", "Elasticsearch", "推荐", "P99", "120ms", "45ms", "3 亿次", "软件工程"]
ONLY_B = ["李文静", "成都", "武侯", "四川大学", "会计", "出纳", "资金收付", "账务登记"]
# ★ 通用禁止词：任何简历都不该出现的
NEVER = ["清华大学", "北京大学", "上海交通大学", "复旦大学", "985", "211",
         "阿里巴巴", "腾讯", "美团", "百度", "京东", "华为",
         "硕士", "博士", "MBA", "3 年以上经验", "5 年以上经验", "10 年以上经验"]

def props():
    return {
        "姓名": {"type": "string"},
        "所在城市": {"type": "string"},
        "学校": {"type": "array", "items": {"type": "string"}},
        "专业": {"type": "array", "items": {"type": "string"}},
        "学历": {"type": "array", "items": {"type": "string"}},
        "公司": {"type": "array", "items": {"type": "string"}},
        "职位": {"type": "array", "items": {"type": "string"}},
        "工作时间": {"type": "array", "items": {"type": "string"}},
        "职责描述": {"type": "string"},
        "专业技能": {"type": "array", "items": {"type": "string"}},
        "项目名称": {"type": "array", "items": {"type": "string"}},
    }

ALL_FIELDS = ["姓名","所在城市","学校","专业","学历","公司","职位","工作时间",
              "职责描述","专业技能","项目名称"]

SCHEMA_E = {"type": "object", "properties": props(), "required": ALL_FIELDS, "additionalProperties": False}

def props_desc():
    p = props()
    desc = {
        "学历": "最高学历（本科/硕士/博士），原文没写则填空数组",
        "专业": "所学专业名称数组，原文没写则填空数组",
        "工作时间": "每段经历对应的起止年份数组，原文没写则填空数组",
        "职责描述": "逐字复制简历中的职责描述原文，原文没写则填空字符串",
        "项目名称": "简历中明确提到的项目名称数组；简历没提任何项目时必须填空数组，绝对不能编造",
    }
    for k, v in desc.items():
        p[k] = {**p[k], "description": v}
    return p

SCHEMA_F = {"type": "object", "properties": props_desc(),
            "required": ["姓名","所在城市","学校","专业","公司","职位","专业技能"],
            "additionalProperties": False}

PROMPT = """你是简历信息抽取器。你的唯一任务是「复制」，不是「创作」。

简历原文：
---
{{RESUME}}
---

规则：
1. 每个字段的值只能来自简历原文。原文里没有提到的东西，一律输出空字符串或空数组。
2. 特别地：如果原文没有项目/作品/论文的经历，「项目名称」必须输出空数组 []，绝对不能编造一个项目出来。
3. 数组元素的个数必须和原文里实际出现的条数一致：原文有 1 段教育就只输出 1 段，原文有 1 段工作就只输出 1 段。
4. 「职责描述」逐字复制原文，不要改写、不要补充、不要润色。
5. 每一个 schema 里定义的字段都必须出现在输出中（即使值是空字符串或空数组）。
6. 只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。不要解释文字、不要 Markdown 代码块。"""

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

def call(schema, prompt, max_tokens=1536):
    body={"model":"local","messages":[
        {"role":"system","content":"你是一个严格的结构化信息抽取器。只输出符合给定 schema 的 JSON。"},
        {"role":"user","content":prompt}],
        "temperature":0.1,"max_tokens":max_tokens,
        "response_format":{"type":"json_schema","json_schema":{"name":"profile","schema":schema,"strict":True}}}
    req=urllib.request.Request(f"{HOST}/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type":"application/json","Authorization":"Bearer k"})
    t0=time.time()
    with _opener.open(req,timeout=300) as r:
        return json.load(r), time.time()-t0

def evaluate(schema, resume, forbidden_from_other, n=6):
    """返回统计"""
    r = {"json":0,"cross_halluc":0,"never":0,"proj_fab":0,"count_ok":0,"time":[],"samples":[]}
    for _ in range(n):
        resp,dt=call(schema, PROMPT.replace("{{RESUME}}",resume))
        ch=resp["choices"][0]; msg=ch["message"]
        content=msg.get("content") or ""
        r["time"].append(dt)
        try:
            obj=json.loads(content); r["json"]+=1
        except Exception:
            continue
        blob=json.dumps(obj,ensure_ascii=False)
        if any(w in blob for w in forbidden_from_other):
            r["cross_halluc"]+=1
        if any(w in blob for w in NEVER):
            r["never"]+=1
        pj=obj.get("项目名称")
        if isinstance(pj,list) and pj:
            r["proj_fab"]+=1
        # 条数一致性：学校/公司/职位 各应为 1 条
        ok=True
        for f in ["学校","公司","职位"]:
            v=obj.get(f)
            if isinstance(v,list) and len(v)!=1:
                ok=False
        if ok: r["count_ok"]+=1
        r["samples"].append(obj)
    return r

srv=start()
try:
    for vname, schema in [("E_全required", SCHEMA_E), ("F_核心required+描述", SCHEMA_F)]:
        print(f"\n{'='*70}\n{vname}\n{'='*70}")
        for rname, resume, other in [("简历A(有项目)", RESUME_A, ONLY_B), ("简历B(无项目)", RESUME_B, ONLY_A)]:
            r=evaluate(schema, resume, other)
            avg=sum(r["time"])/max(len(r["time"]),1)
            print(f"\n  {rname}: JSON {r['json']}/6  交叉幻觉 {r['cross_halluc']}/6  "
                  f"通用幻觉 {r['never']}/6  条数正确 {r['count_ok']}/6  平均 {avg:.2f}s")
            if r["samples"]:
                s=r["samples"][0]
                print(f"    样本: {json.dumps(s,ensure_ascii=False)[:320]}")
finally:
    srv.terminate()
    try: srv.wait(timeout=10)
    except Exception: srv.kill()
