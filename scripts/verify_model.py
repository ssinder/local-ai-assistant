#!/usr/bin/env python3
"""
模型文件完整性校验：对比本地 GGUF 与 HF 官方记录的 SHA-256。

★ 为什么必须有这个工具（第三轮实测踩坑）：
  分段并行下载时，若服务端/代理忽略 Range 头返回 200，各分段会写到
  错误偏移 —— **文件大小完全正确，但内容损坏**。
  表现：llama-server 能正常加载、tok/s 也正常，但输出是无意义的
  token 碎片（实测 MiniCPM5-2B 输出「汉汉汉汉…」/「groupgroupgroup…」）。
  尾部非零校验查不出来，只有 SHA-256 能查。

用法：
  python3 scripts/verify_model.py minicpm5-2b-q4km.gguf
  python3 scripts/verify_model.py --repo openbmb/MiniCPM5-2B-GGUF \
          --file MiniCPM5-2B-Q4_K_M.gguf minicpm5-2b-q4km.gguf
"""
import argparse
import hashlib
import json
import os
import sys
import urllib.request

# ★ 代理读环境变量，不写死 clash 端口；未设置时走系统默认。
PROXY = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") \
        or os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy") or ""
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"


def opener():
    if PROXY:
        return urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": PROXY, "https": PROXY}))
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def hf_tree(repo):
    url = f"https://huggingface.co/api/models/{repo}/tree/main"
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with opener().open(req, timeout=60) as r:
        return json.load(r)


def sha256_of(path, chunk=1 << 22):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for blk in iter(lambda: f.read(chunk), b""):
            h.update(blk)
    return h.hexdigest()


def verify(path, repo=None, fname=None):
    size = os.path.getsize(path)
    print(f"\n文件: {path}")
    print(f"大小: {size} bytes ({size/2**30:.3f} GiB)")

    if repo and fname:
        tree = hf_tree(repo)
        target = None
        for node in tree:
            if node.get("path") == fname:
                target = node
                break
        if not target:
            print(f"✗ HF 仓库 {repo} 中找不到 {fname}")
            return False
        lfs = target.get("lfs") or {}
        want_sha = lfs.get("oid")
        want_size = lfs.get("size") or target.get("size")
    else:
        print("（未指定 --repo/--file，无法取官方 sha256）")
        return False

    print(f"官方大小: {want_size}")
    if want_size != size:
        print(f"✗ 大小不符（本地 {size} vs 官方 {want_size}）")
        return False
    print("✓ 大小一致")

    if not want_sha:
        print("⚠ 官方未提供 sha256")
        return False

    print(f"官方 sha256: {want_sha}")
    print("计算本地 sha256 ...", flush=True)
    got = sha256_of(path)
    print(f"本地 sha256: {got}")
    if got == want_sha:
        print("✓ SHA-256 一致 —— 文件完整")
        return True
    print("✗ SHA-256 不一致 —— 文件内容已损坏，必须重新下载")
    return False


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("path", help="本地 gguf 路径")
    ap.add_argument("--repo", default="", help="HF 仓库 ID")
    ap.add_argument("--file", default="", help="仓库内的文件名")
    args = ap.parse_args()
    ok = verify(args.path, args.repo or None, args.file or None)
    sys.exit(0 if ok else 1)
