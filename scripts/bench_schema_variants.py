#!/usr/bin/env python3
"""
对照实验：required 收敛程度 vs 信息完整度
A: required=["姓名"]                    （当前方案）
B: required=["姓名","所在城市","学校","公司","职位"]
C: required=[] + 每个字段带 description 提示
D: required=["姓名"] + description 提示

关注：字段召回率（原文有的信息被抽出来多少）vs 幻觉率
"""
import json, subprocess, sys, time, os, signal
import urllib.request

PORT = 8213
HOST = f"http://127.0.0.1:{PORT}"
MODEL = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "qwen3.5-0.8b-q4km.gguf")
LLAMA = "/tmp/llamatest/llama-b12038/llama-server"
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

RESUME = """张明远，男，1996年3月生，现居上海市浦东新区。
2014-2018 就读于浙江大学软件工程专业，本科。
2019-2022 任职于字节跳动后端开发工程师，负责推荐系统的召回与排序模块，日均处理请求 3 亿次。
技能：Python、Go、MySQL、Redis、Kubernetes、Spark、Flink、Docker、Linux、Git、Elasticsearch、消息队列。
2021年主导的推荐召回优化项目使 P99 延迟从 120ms 降低到 45ms。
"""

def props(with_desc=False):
    d = {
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
    if with_desc:
        desc = {
            "姓名": "简历中的人名",
            "所在城市": "简历中明确写出的居住或工作城市，没有则填空字符串",
            "学校": "就读的学校名称数组，没有则填空数组",
            "专业": "就读的专业名称数组，没有则填空数组",
            "学历": "最高学历（本科/硕士/博士），没有则填空数组",
            "公司": "任职过的公司名称数组，没有则填空数组",
            "职位": "担任的职位名称数组，没有则填空数组",
            "工作时间": "每段经历对应的起止年份数组，没有则填空数组",
            "职责描述": "逐字复制简历中的职责描述原文，没有则填空字符串",
            "专业技能": "简历中列出的技能数组，没有则填空数组",
            "项目名称": "简历中明确提到的项目名称数组；如果简历根本没提项目，必须填空数组",
        }
        for k, v in desc.items():
            d[k] = {**d[k], "description": v}
    return d

VARIANTS = {
    "A_required仅姓名": {"type": "object", "properties": props(), "required": ["姓名"], "additionalProperties": False},
    "B_required含6核心": {"type": "object", "properties": props(),
        "required": ["姓名", "所在城市", "学校", "公司", "职位", "专业技能"], "additionalProperties": False},
    "C_无required带描述": {"type": "object", "properties": props(True), "required": [], "additionalProperties": False},
    "D_仅姓名+描述": {"type": "object", "properties": props(True), "required": ["姓名"], "additionalProperties": False},
}

# 期望抽到的关键事实（原文有的）
EXPECT_FIELDS = ["姓名", "所在城市", "学校", "公司", "职位", "专业技能", "学历", "专业", "工作时间", "职责描述", "项目名称"]
# 幻觉关键词
FORBIDDEN = ["北京", "上海交通大学", "清华大学", "985", "阿里巴巴", "腾讯", "美团", "硕士", "博士", "3年以上"]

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

def call(schema,prompt):
    body={"model":"local","messages":[
        {"role":"system","content":"你是一个严格的结构化信息抽取器。只输出符合给定 schema 的 JSON。"},
        {"role":"user","content":prompt}],
        "temperature":0.1,"max_tokens":1024,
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
""" + RESUME + """---

规则：
1. 每个字段的值只能来自简历原文。原文里没有提到的东西，一律输出空字符串或空数组。
2. 特别地：如果原文没有项目/作品/论文的经历，「项目名称」必须输出空数组 []，绝对不能编造一个项目出来。
3. 数组元素的个数必须和原文里实际出现的条数一致。
4. 「职责描述」逐字复制原文，不要改写、不要补充、不要润色。
5. 每一个 schema 里定义的字段都必须出现在输出中（即使值是空字符串或空数组）。
6. 只输出 JSON 对象，第一个字符是 {，最后一个字符是 }。不要解释文字、不要 Markdown 代码块。"""

srv=start()
try:
    for vname, schema in VARIANTS.items():
        print(f"\n{'='*66}\n{vname}\n{'='*66}")
        field_hits={}
        halluc=0; jsonok=0; empty_ok=0
        for i in range(4):
            resp,dt=call(schema,PROMPT)
            ch=resp["choices"][0]; msg=ch["message"]
            content=msg.get("content") or ""
            try:
                obj=json.loads(content); jsonok+=1
            except Exception as e:
                print(f"  [{i}] JSON 失败: {e} | {content[:120]}")
                continue
            # 字段是否出现
            for f in EXPECT_FIELDS:
                if f in obj:
                    v=obj[f]
                    if v not in (None, "", []):
                        field_hits[f]=field_hits.get(f,0)+1
            blob=json.dumps(obj,ensure_ascii=False)
            if any(w in blob for w in FORBIDDEN):
                halluc+=1
            if i==0:
                print(f"  样本输出: {json.dumps(obj,ensure_ascii=False)[:400]}")
        print(f"\n  JSON 合规: {jsonok}/4   幻觉: {halluc}/4")
        print("  字段召回 (4次中命中次数):")
        for f in EXPECT_FIELDS:
            n=field_hits.get(f,0)
            mark = "✓" if n>=3 else ("△" if n>0 else "✗")
            print(f"    {mark} {f:8s} {n}/4")
finally:
    srv.terminate()
    try: srv.wait(timeout=10)
    except Exception: srv.kill()
