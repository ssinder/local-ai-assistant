#!/usr/bin/env python3
"""
下载 Qwen3.5 GGUF 到项目 .models/ 目录。
分段并行 + 严格校验 HTTP 206 / Content-Range（走 clash 代理）。
"""
import os, sys, threading, urllib.request, time, hashlib

PROXY = "http://127.0.0.1:7897"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"

def opener():
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": PROXY, "https": PROXY}))

def head_size(url):
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": UA})
    with opener().open(req, timeout=60) as r:
        return int(r.headers.get("Content-Length", 0))

def range_get(url, start, end, path, idx, done):
    want = end - start + 1
    for attempt in range(10):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA, "Range": f"bytes={start}-{end}"})
            with opener().open(req, timeout=180) as r:
                if r.status != 206:
                    raise RuntimeError(f"expected 206, got {r.status}")
                cr = r.headers.get("Content-Range", "")
                if not cr.startswith(f"bytes {start}-{end}/"):
                    raise RuntimeError(f"bad Content-Range: {cr!r}")
                with open(path, "r+b") as f:
                    f.seek(start)
                    pos = start
                    while pos <= end:
                        buf = r.read(1 << 20)
                        if not buf:
                            break
                        f.write(buf)
                        pos += len(buf)
                        done[idx] = pos - start
            if done[idx] >= want:
                return
            start = start + done[idx]
        except Exception as e:
            sys.stderr.write(f"  part{idx} retry {attempt}: {e}\n")
            time.sleep(3)
    raise RuntimeError(f"part {idx} failed")

def download(repo, fname, out, nthreads=8, expect_sha=None):
    url = f"https://huggingface.co/{repo}/resolve/main/{fname}"
    total = head_size(url)
    print(f"target {total/1e9:.3f} GB -> {out}", flush=True)
    if not (os.path.exists(out) and os.path.getsize(out) == total):
        with open(out, "wb") as f:
            f.truncate(total)
    chunk = total // nthreads + 1
    done = [0] * nthreads
    ths = []
    for i in range(nthreads):
        s, e = i * chunk, min(total - 1, (i + 1) * chunk - 1)
        if s > e:
            continue
        t = threading.Thread(target=range_get, args=(url, s, e, out, i, done))
        t.start()
        ths.append(t)
    t0 = time.time()
    while any(t.is_alive() for t in ths):
        time.sleep(5)
        got = sum(done)
        el = max(time.time() - t0, 1)
        print(f"  {got/1e6:.0f}/{total/1e6:.0f} MB  {got/el/1e6:.1f} MB/s", flush=True)
    for t in ths:
        t.join()
    print(f"  downloaded in {time.time()-t0:.0f}s", flush=True)

    if expect_sha:
        h = hashlib.sha256()
        with open(out, "rb") as f:
            for blk in iter(lambda: f.read(1 << 22), b""):
                h.update(blk)
        got = h.hexdigest()
        print(f"  sha256 {got}")
        if got != expect_sha:
            raise RuntimeError(f"sha256 mismatch: got {got}, want {expect_sha}")
        print("  sha256 OK")

    # 尾部非零校验 —— 预分配但未写入的文件会全零
    with open(out, "rb") as f:
        f.seek(-4096, 2)
        tail = f.read(4096)
    if tail == b"\x00" * 4096:
        raise RuntimeError("file tail is all zeros -> download incomplete")
    print("  tail check OK")

if __name__ == "__main__":
    repo, fname, out = sys.argv[1], sys.argv[2], sys.argv[3]
    sha = sys.argv[4] if len(sys.argv) > 4 else None
    download(repo, fname, out, expect_sha=sha)
