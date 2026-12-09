#!/usr/bin/env python3
"""
下载 Qwen3.5 GGUF 到项目 .models/ 目录。
分段并行 + 严格校验 HTTP 206 / Content-Range（走 clash 代理）。
"""
import os, sys, threading, urllib.request, time, hashlib

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"

# ★ 下载源（主源 + 国内镜像），可用 MODEL_MIRRORS 覆盖（逗号分隔）。
#   2026-12-09 实测：国内直连 huggingface.co 超时，hf-mirror.com 可达 ——
#   只有一个源等于「仓库名修对了也下不到」。
MIRRORS = [m.strip().rstrip("/") for m in
           (os.environ.get("MODEL_MIRRORS") or
            "https://huggingface.co,https://hf-mirror.com").split(",")
           if m.strip()]

# ★ 代理一律读环境变量，不写死到某台机器的 clash 端口。
#   未设置时 ProxyHandler({}) 会让 urllib 走系统默认（直连或系统代理），
#   外部用户在干净机器上不会因为某个不存在的本地代理端口而全线失败。
PROXY = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") \
        or os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy") or ""

def opener():
    if PROXY:
        return urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": PROXY, "https": PROXY}))
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))

def head_size(url):
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": UA})
    with opener().open(req, timeout=60) as r:
        return int(r.headers.get("Content-Length", 0))

def range_get(url, start, end, path, idx, done):
    """下载 [start, end] 区间到 path 的对应偏移。

    ★★ 第四轮实测定位到的真 bug（此前一直让下载结果「大小对但内容损坏」）：

    原实现：
        want = end - start + 1        ← want 从不更新
        done[idx] = pos - start       ← 相对「当前 start」的量
        start = start + done[idx]     ← start 前移后，want 仍是旧值

    续传一次后，done[idx] 变成「相对新 start 的量」，永远达不到 want，
    于是 start 不断前移、写入越界 → 各分片内容错位。
    表现：文件总大小完全正确，但 SHA-256 不匹配；
          llama-server 能正常加载、tok/s 也正常，但输出是乱码碎片。

    修复：用 base 固定本分片起点，got 始终是「从 base 起的累计下载量」，
         每次重试从 base+got 继续，want 不变。
         另外严格限制单次写入长度，防止代理返回超量数据导致越界。
    """
    base = start                    # 本分片原始起点（全局坐标）
    want = end - base + 1           # 本分片总长度（固定）
    got = 0                         # 已下载量（从 base 起算）
    for attempt in range(10):
        try:
            req_start = base + got
            if req_start > end:
                return
            req = urllib.request.Request(url, headers={
                "User-Agent": UA, "Range": f"bytes={req_start}-{end}"})
            with opener().open(req, timeout=180) as r:
                if r.status != 206:
                    raise RuntimeError(f"expected 206, got {r.status}")
                cr = r.headers.get("Content-Range", "")
                if not cr.startswith(f"bytes {req_start}-{end}/"):
                    raise RuntimeError(f"bad Content-Range: {cr!r}")
                with open(path, "r+b") as f:
                    f.seek(req_start)
                    pos = req_start
                    while pos <= end:
                        # ★ 严格限制写入长度 —— 代理可能返回超量数据
                        remain = end - pos + 1
                        buf = r.read(min(1 << 20, remain))
                        if not buf:
                            break
                        f.write(buf)
                        pos += len(buf)
                        got = pos - base
                        done[idx] = got
            if got >= want:
                return
        except Exception as e:
            sys.stderr.write(f"  part{idx} retry {attempt}: {e}\n")
            time.sleep(3)
    raise RuntimeError(f"part {idx} failed")

def pick_source(repo, fname):
    """★ 按镜像顺序找一个可用源，返回 (url, total)。全部失败则抛错并列出每个源的原因。"""
    errors = []
    for base in MIRRORS:
        url = f"{base}/{repo}/resolve/main/{fname}"
        try:
            total = head_size(url)
            if total > 0:
                return url, total
            errors.append(f"  · {base} → 没返回文件长度")
        except Exception as e:
            errors.append(f"  · {base} → {e}")
    raise RuntimeError("所有下载源都连不上：\n" + "\n".join(errors))


def hf_sha256(repo, fname):
    """从 tree API 拉取文件的官方 SHA-256（lfs.oid），按镜像顺序尝试。

    ★ 这是必须的：分段并行下载在代理返回 200（忽略 Range）时会静默写错偏移，
      文件大小正确但内容损坏 —— 尾部非零校验查不出来，只有 SHA-256 能查。
    """
    import json
    errors = []
    for base in MIRRORS:
        url = f"{base}/api/models/{repo}/tree/main"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with opener().open(req, timeout=60) as r:
                tree = json.load(r)
            for node in tree:
                if node.get("path") == fname:
                    lfs = node.get("lfs") or {}
                    oid = lfs.get("oid") or ""
                    if oid:
                        return oid
            errors.append(f"  · {base} → 没找到 {fname} 的 lfs.oid")
        except Exception as e:
            errors.append(f"  · {base} → {e}")
    sys.stderr.write("  ⚠ 取官方 SHA-256 失败：\n" + "\n".join(errors) + "\n")
    return ""


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for blk in iter(lambda: f.read(1 << 22), b""):
            h.update(blk)
    return h.hexdigest()


def download(repo, fname, out, nthreads=8, expect_sha=None):
    # ★★ 独占锁：防止两个下载进程同时写同一个目标文件。
    #
    #   第五轮实测踩到的坑：上一轮遗留的后台下载任务没被清理，
    #   与新一轮重下并行运行、同时写同一个 .gguf —— 结果两个进程
    #   各自的 Range 分段互相覆盖，最终文件「大小完全正确、
    #   SHA-256 不匹配」。而且这种损坏在下载日志里完全看不出来
    #   （两个任务都报 "downloaded in XXXs"）。
    #
    #   这与「续传逻辑 bug」是两种不同的损坏机制，但结果一样：
    #   靠 SHA-256 才能发现。所以除了校验，必须**从源头防止并发写**。
    lock_path = out + ".dl.lock"
    lock_fd = None
    try:
        lock_fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.write(lock_fd, f"pid={os.getpid()}\n".encode())
    except FileExistsError:
        raise RuntimeError(
            f"✗ 目标文件正在被另一个下载进程占用: {out}\n"
            f"  锁文件: {lock_path}\n"
            f"  → 请先停掉那个任务（或确认它已退出后删除该锁文件）再重试。\n"
            f"  ★ 并发写同一文件会产生「大小对但内容损坏」的假象，SHA-256 必然不匹配。")

    try:
        _download_locked(repo, fname, out, nthreads, expect_sha)
    finally:
        try:
            os.close(lock_fd)
        except Exception:
            pass
        try:
            os.remove(lock_path)
        except Exception:
            pass


def _download_locked(repo, fname, out, nthreads, expect_sha):
    url, total = pick_source(repo, fname)
    print(f"source {url}", flush=True)
    print(f"target {total/1e9:.3f} GB -> {out}", flush=True)

    # ★ 自动取官方 SHA-256（除非显式传入）。不校验就会踩「大小对但内容损坏」的坑。
    if expect_sha is None:
        expect_sha = hf_sha256(repo, fname)
        if expect_sha:
            print(f"  官方 sha256: {expect_sha}", flush=True)
        else:
            print("  ⚠ 无法从 HF API 取到 sha256 —— 只能靠尾部检查，"
                  "分段下载损坏风险仍在", flush=True)

    # 已有文件且大小一致 → 复用，但仍要校验 sha256
    reuse = os.path.exists(out) and os.path.getsize(out) == total

    if not reuse:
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
    else:
        print("  文件已存在且大小一致，复用（仍会校验 sha256）", flush=True)

    if expect_sha:
        got = sha256_of(out)
        print(f"  sha256 {got}")
        if got != expect_sha:
            raise RuntimeError(f"sha256 mismatch: got {got}, want {expect_sha}\n"
                               f"  → 文件内容损坏，必须删除后重新下载")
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
    # ★ 第 4 个参数是钉死的官方 SHA-256（空串 → 退化为联网查 API）
    sha = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4].strip() else None
    download(repo, fname, out, expect_sha=sha)
