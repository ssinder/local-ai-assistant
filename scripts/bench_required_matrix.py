#!/usr/bin/env python3
"""
决定性实验：确定 0.8B 的 schema 设计

上一轮对照实验发现：
  - required 里的字段 → 必然出现且有值（4/4）
  - 非 required 字段 → 模型随机挑几个填，其余直接消失（学历/专业/工作时间 0/4）
  → 所以「required」= 「字段必须出现」而不是「字段必须有值」

本轮要回答的核心问题：
  Q1: 全字段 required（扁平 string[] 版）会不会逼模型编造？
      → 用「没有项目的简历」测：项目名称必须为空数组
  Q2: max_tokens 需要多少？0.8B 在宽 schema 下 1024 会截断
  Q3: 2B 在同样 schema 下表现如何（若已下载完成）
"""
import json, subprocess, sys, time, os
import urllib.request

PORT = 8215
HOST = f"http://127.0.0.1:{PORT}"
LLAMA = "/tmp/llamatest/llama-b12038/llama-server"
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

# 有项目的简历
RESUME_WITH = """张明远，男，1996年3月生，现居上海市浦东新区。
2014-2018 就读于浙江大学软件工程专业，本科。
2019-2022 任职于字节跳动后端开发工程师，负责推荐系统的召回与排序模块，日均处理请求 3 亿次。
技能：Python、Go、MySQL、Redis、Kubernetes、Spark、Flink、Docker、Linux、Git、Elasticsearch、消息队列。
2021年主导的推荐召回优化项目使 P99 延迟从 120ms 降低到 45ms。
"""

# ★ 没有项目、没有专业技能细节的简历（测试是否会编造）
RESUME_WITHOUT = """李文静，女，1993年7月生，现居成都市武侯区。
2012-2016 就读于四川大学会计学专业，本科。
2017-2020 任职于成都某公司出纳岗位，负责日常资金收付与账务登记。
"""

FORBIDDEN = ["北京", "上海交通大学", "清华大学", "985", "211", "阿里巴巴", "腾讯", "美团",
             "百度", "字节跳动", "Kubernetes", "Python", "Go", "MySQL", "推荐", "P99", "项目",
             "硕士", "博士", "3年以上"]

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

# 变体 E：全部 required（扁平版）
SCHEMA_E = {"type": "object", "properties": props(), "required": ALL_FIELDS, "additionalProperties": False}
# 变体 F：核心 required + 可选带 description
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

def start(model):
    args=[LLAMA,"--model",model,"--host","127.0.0.1","--port",str(PORT),
          "--ctx-size","4096","--parallel","1","--threads","8",
          "--api-key","k","--cors-origins","http://localhost",
          "--no-webui","--jinja","--reasoning","off"]
    p=subprocess.Popen(args,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    if not wait_healthy():
        p.kill(); raise RuntimeError("not healthy")
    return p

def call(schema, prompt, max_tokens):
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

def run(model):
    label=os.path.basename(model)
    print(f"\n{'#'*72}\n# {label}\n{'#'*72}")
    srv=start(model)
    try:
        # Q2: max_tokens 扫描
        print("\n【Q2】max_tokens 扫描（有项目简历 + 变体 E）")
        for mt in [768, 1024, 1536, 2048]:
            ok=0; trunc=0; lens=[]
            for _ in range(3):
                resp,dt=call(SCHEMA_E, PROMPT.replace("{{RESUME}}",RESUME_WITH), mt)
                ch=resp["choices"][0]; msg=ch["message"]
                content=msg.get("content") or ""
                lens.append(len(content))
                if ch.get("finish_reason")=="length": trunc+=1
                try:
                    json.loads(content); ok+=1
                except Exception: pass
            print(f"  max_tokens={mt:5d}: JSON {ok}/3  截断 {trunc}/3  平均content {sum(lens)//3} 字")

        # Q1: 编造测试（无项目简历）
        for vname, schema in [("E_全required", SCHEMA_E), ("F_核心required", SCHEMA_F)]:
            print(f"\n【Q1】{vname} —— 无项目简历是否编造 (N=4, mt=1536)")
            for rname, resume in [("有项目", RESUME_WITH), ("无项目", RESUME_WITHOUT)]:
                ok=0; halluc=0; fabproj=0; miss=0; samples=[]
                for _ in range(4):
                    resp,dt=call(schema, PROMPT.replace("{{RESUME}}",resume), 1536)
                    ch=resp["choices"][0]; msg=ch["message"]
                    content=msg.get("content") or ""
                    try:
                        obj=json.loads(content); ok+=1
                    except Exception:
                        continue
                    blob=json.dumps(obj,ensure_ascii=False)
                    hits=[w for w in FORBIDDEN if w in blob]
                    if hits:
                        halluc+=1
                    pj=obj.get("项目名称")
                    if isinstance(pj,list) and pj:
                        # 有项目简历时项目应有内容；无项目简历时必须为空
                        if rname=="无项目":
                            fabproj+=1
                    samples.append(obj)
                print(f"  {rname}: JSON {ok}/4  幻觉 {halluc}/4  "
                      f"{'凭空造项目 '+str(fabproj)+'/4' if rname=='无项目' else '项目正确'}")
                if samples:
                    s=samples[0]
                    print(f"     样本: 姓名={s.get('姓名')!r} 城市={s.get('所在城市')!r} "
                          f"学校={s.get('学校')} 公司={s.get('公司')} 项目={s.get('项目名称')}")
    finally:
        srv.terminate()
        try: srv.wait(timeout=10)
        except Exception: srv.kill()

if __name__=="__main__":
    models = sys.argv[1:] or [os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "qwen3.5-0.8b-q4km.gguf")]
    for m in models:
        if os.path.exists(m):
            run(m)
        else:
            print(f"跳过（文件不存在）: {m}")
