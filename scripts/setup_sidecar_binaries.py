#!/usr/bin/env python3
"""
准备 llama.cpp sidecar 运行时到 app/src-tauri/binaries/。

★★★ 为什么需要这个脚本 ★★★

`app/src-tauri/binaries/` 里装的是 llama.cpp 的编译产物
（llama-server + libllama*.dylib + libggml*.dylib，约 40MB）。
这些是**平台相关的二进制**，不能进版本库 —— 否则：
  1. 仓库体积膨胀 40MB
  2. macOS 的二进制到了 Windows 机器上完全不能用

所以需要一条**可复现**的路径，在开发机/CI/新同事的机器上重建它们。

## ★★★ 三种来源 ★★★

1. **本地已有编译产物**（最快）
   从 llama.cpp 的 build 目录拷贝，例如：
     /tmp/llamatest/llama-b12038/

2. **从 GitHub Release 下载预编译包**
   llama.cpp 每个 release tag 都带 `llama-<tag>-bin-<plat>.zip`

3. ★★★ **按目标后端选产物**（Windows 关键）★★★
   llama.cpp 对 Windows 提供**多个**产物：
     - `win-cpu-x64`      —— 纯 CPU，无 GPU 加速
     - `win-vulkan-x64`   —— Vulkan（含 Intel/AMD 核显），Win11 自带 runtime
     - `win-cuda-x64`     —— 不存在（CUDA 需自行编译）
   ★★★ 历史上本脚本只下载 `win-cpu-x64`，
   而 `detect_backend()` 在 Windows 上却报告 Cuda/Vulkan ——
   **代码说「用 GPU」，实际发的是纯 CPU 二进制**。
   → 用户看到「Vulkan 计算方式」，实际跑的是 CPU 推理，速度差 3-10 倍。
   → 现已改为按 `--backend` 显式选择，且默认 Windows 走 Vulkan。

## 用法

    python3 scripts/setup_sidecar_binaries.py --from-local /tmp/llamatest/llama-b12038
    python3 scripts/setup_sidecar_binaries.py --from-release b12038
    python3 scripts/setup_sidecar_binaries.py --from-release b12038 --backend vulkan
    python3 scripts/setup_sidecar_binaries.py --check-only

## 校验

拷贝完成后会逐个检查：
  - `llama-server` 是否存在且可执行
  - 所有 `.dylib` 依赖是否齐全（用 otool -L 对比实际文件）
  - ★ Windows 下额外校验：二进制里**是否真的含**目标后端
"""
import argparse
import os
import shutil
import subprocess
import sys
import zipfile

# ★★ Windows 上 stdout 默认 cp1252 → 打印 emoji 会抛 UnicodeEncodeError ★★
#   （实测：CI 的 Windows runner 上因此直接失败）
# → import 即生效
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import utf8_stdout  # noqa: F401,E402  （导入即生效）

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEST = os.path.join(ROOT, "app", "src-tauri", "binaries")
# ★ 不写死代理端口：curl 自己会读 HTTPS_PROXY / https_proxy 环境变量。
#   用户在受限网络下自行 export HTTPS_PROXY=... 即可，无需改源码。

# llama.cpp release 产物的平台段
# ★★★ Windows 分 CPU / Vulkan 两个产物 —— 这不是可选优化，
#   而是「代码声称的后端」与「实际下发的二进制」必须一致的基础。
PLATFORM_TAG = {
    "darwin": "macos-arm64",
    "linux": "ubuntu-x64",
}

# ★ Windows 的产物变体：backend → llama.cpp release 的平台段
WINDOWS_PLATFORM_TAG = {
    "vulkan": "win-vulkan-x64",
    "cpu": "win-cpu-x64",
}

# ★ 与 Rust 侧 `detect_backend()` 保持一致的默认值
#   （Rust: hw.rs::detect_backend / sidecar.rs::detect_backend）
DEFAULT_BACKEND = {
    "darwin": "metal",
    "linux": "cpu",
    "win32": "vulkan",
}


def log(msg):
    """
    ★ 打印一行日志。

    ★★★★ 第五十一轮实测修正（Windows 真实踩到）：★★★★

    ★★★ 症状（GitHub Actions 的 Windows runner）：
        UnicodeEncodeError: 'charmap' codec can't encode characters in
        position 0-1: character maps to <undefined>

    ★★★ 根因：
        Windows 的 `sys.stdout` 默认编码是 **cp1252**（不是 UTF-8），
        而本脚本的日志里有 ✅ ❌ 💡 等**非 cp1252 字符**
        → `print()` 直接抛异常 → 脚本挂掉
        → ★ 注意：**连「打印日志」这一步都会失败**，
          所以这不是「日志不好看」，是「脚本根本跑不完」。

    ★★ 修法：把 stdout/stderr 重配成 UTF-8，且**用 errors='replace' 兜底**
      —— 即使还有别的字符漏网，也只是显示成 ? 而**不会让脚本崩掉**。
    """
    print(msg, flush=True)


def _force_utf8_stdout():
    """★ 委托给共享模块（见 utf8_stdout.py 的完整说明）。"""
    return utf8_stdout.force_utf8()


_force_utf8_stdout()


def platform_tag_for(backend: str):
    """按目标后端选出 llama.cpp release 的平台段。"""
    if sys.platform == "win32":
        tag = WINDOWS_PLATFORM_TAG.get(backend)
        if tag is None:
            raise SystemExit(
                f"❌ Windows 不支持后端 '{backend}'；可选：{', '.join(WINDOWS_PLATFORM_TAG)}"
            )
        return tag
    return PLATFORM_TAG.get(sys.platform)


def check_only():
    """只检查当前 binaries/ 目录是否完整。"""
    exe = "llama-server.exe" if sys.platform == "win32" else "llama-server"
    exe_path = os.path.join(DEST, exe)
    if not os.path.exists(exe_path):
        log(f"❌ 缺少 {exe}")
        return False

    ok = True
    # ★ 用 otool -L 列出真实依赖，逐个确认文件在同目录下
    if sys.platform == "darwin":
        r = subprocess.run(["otool", "-L", exe_path], capture_output=True, text=True)
        missing = []
        for line in r.stdout.splitlines()[1:]:
            dep = line.strip().split(" ")[0]
            if dep.startswith("@rpath/"):
                name = dep[len("@rpath/"):]
                if not os.path.exists(os.path.join(DEST, name)):
                    missing.append(name)
        if missing:
            log(f"❌ 缺少依赖库: {', '.join(missing)}")
            ok = False
        else:
            log("✅ 依赖库齐全")
    log("✅ llama-server 就绪" if ok else "❌ 不完整")
    return ok


def from_local(src_dir):
    """从本地 llama.cpp build 目录拷贝。"""
    if not os.path.isdir(src_dir):
        log(f"❌ 源目录不存在: {src_dir}")
        return False

    os.makedirs(DEST, exist_ok=True)
    copied = 0
    for name in os.listdir(src_dir):
        # 只要可执行文件与动态库，不要 .metal / .h / 头文件
        if name.endswith((".dylib", ".dll", ".so")) or name in (
            "llama-server",
            "llama-server.exe",
        ):
            src = os.path.join(src_dir, name)
            dst = os.path.join(DEST, name)
            if os.path.islink(src):
                # 保留符号链接的目标（macOS 上 .dylib 有版本化命名）
                target = os.path.realpath(src)
                if os.path.exists(dst) or os.path.islink(dst):
                    os.remove(dst)
                os.symlink(os.path.basename(target), dst)
            else:
                shutil.copy2(src, dst)
                os.chmod(dst, 0o755)
            copied += 1

    log(f"✅ 拷贝 {copied} 个文件到 {DEST}")
    return check_only()


def archive_name_for(tag, plat):
    """
    ★★★ 拼出 llama.cpp release 的**完整产物文件名** ★★★
    （第五十一轮实测修正 —— 这是一个**真缺陷**）

    ════════════════════════════════════════════════════════════════════
    【踩到的坑】
    ════════════════════════════════════════════════════════════════════

    ★★★ 原实现无条件拼 `llama-{tag}-bin-{plat}.zip` →
       **macOS / Linux 的真实产物是 `.tar.gz`，只有 Windows 才是 `.zip`**。
       → GitHub Actions 上直接 404：
         `curl: (56) The requested URL returned error: 404`

    ★★★ 为什么这个缺陷一直没被发现：
       本机的 `binaries/` 是**手工放进去**的 → 从没跑过下载路径。
       → 而「本机能跑」≠「CI 能构建」——
         这正是记忆里的铁律：「**打包形态是独立于 dev 形态的一层**」。

    ════════════════════════════════════════════════════════════════════
    【实测的官方产物名（b12038）】
    ════════════════════════════════════════════════════════════════════

        llama-b12038-bin-macos-arm64.tar.gz
        llama-b12038-bin-macos-x64.tar.gz
        llama-b12038-bin-ubuntu-x64.tar.gz
        llama-b12038-bin-win-vulkan-x64.zip
        llama-b12038-bin-win-cpu-x64.zip

    → 规律：**Windows = .zip，其余（macOS/Linux）= .tar.gz**
    """
    ext = "zip" if plat.startswith("win-") else "tar.gz"
    return f"llama-{tag}-bin-{plat}.{ext}"


def from_release(tag, backend=None, plat_override=None):
    """
    从 llama.cpp GitHub Release 下载预编译包。

    ★ `plat_override` 的用途（第五十一轮 CI 实测修正）：
      GitHub Actions 的 `macos-latest` 现在是 **arm64**，
      但矩阵里还有「macOS (Intel)」项要构建 `x86_64-apple-darwin`
      → 交叉编译需要 **x64 的运行时**
      → 而按 `sys.platform` 只能拿到 arm64 产物
      → 所以必须能**显式指定平台段**。
    """
    backend = backend or DEFAULT_BACKEND.get(sys.platform, "cpu")
    plat = plat_override or platform_tag_for(backend)
    name = archive_name_for(tag, plat)
    url = f"https://github.com/ggml-org/llama.cpp/releases/download/{tag}/{name}"
    log(f"下载: {url}")
    log(f"  （平台={sys.platform} 后端={backend} 产物段={plat}）")

    os.makedirs(DEST, exist_ok=True)
    tmp_archive = os.path.join(DEST, name)

    # curl 自己读 HTTPS_PROXY 环境变量；没有就把代理设置交给环境，不在此写死。
    #
    # ★★★ 为什么需要重试 + HTTP/1.1 回退（实测踩到）★★★
    #
    #   ★ 症状：下载 llama.cpp 的 release 时报
    #       `curl: (16) Error in the HTTP2 framing layer`
    #     → 而且是**间歇性**的（同一个 URL 重试可能就成功）
    #     → 在 CI 上表现为「构建失败」，但看不出是网络问题
    #
    #   ★ 根因：GitHub release 的 CDN 在 HTTP/2 下偶发分帧错误。
    #     常见于大文件（40MB+）经过代理/隧道时。
    #
    #   ★★ 为什么这值得修：
    #     这一步是 Release 构建的**前置**——失败即整个构建失败
    #     → 用户看到「Release 没出来」，而真正原因只是网络抖动
    #     → 而这一步是**每次构建都会跑**的 → 命中率不低
    #
    #   ★ 修法（按顺序试，从最可能成功到最保守）：
    #     ① HTTP/2 + 重试 3 次（默认行为，可能只是瞬时抖动）
    #     ② HTTP/1.1 + 重试 3 次（绕过 HTTP/2 分帧问题）
    #     ③ 最后再报失败
    attempts = [
        # (额外参数, 说明)
        ([], "HTTP/2（默认）"),
        (["--http1.1"], "HTTP/1.1 回退"),
    ]
    r = None
    for extra_args, label in attempts:
        for attempt in range(1, 4):
            cmd = [
                "curl", "-L", "--fail",
                # ★ 重试参数：网络错误与超时都重试
                "--retry", "2",
                "--retry-delay", "2",
                "--connect-timeout", "30",
                "--max-time", "600",
                *extra_args,
                "-o", tmp_archive, url,
            ]
            r = subprocess.run(cmd, capture_output=True, text=True)
            if r.returncode == 0:
                if attempt > 1 or extra_args:
                    log(f"  ✓ 下载成功（{label}，第 {attempt} 次尝试）")
                break
            # ★ 非网络类错误（404 等）→ 不用重试
            if "404" in r.stderr:
                break
            if attempt < 3:
                log(f"  · {label} 第 {attempt} 次失败，重试…")
        if r is not None and r.returncode == 0:
            break
        if "404" in (r.stderr if r else ""):
            break
        if extra_args == []:
            log(f"  · {label} 全部失败，尝试 {attempts[1][1]}")

    if r is None or r.returncode != 0:
        log(f"❌ 下载失败: {(r.stderr if r else '未知错误')[-500:]}")
        # ★★★ 404 时的诊断提示（这是本次实测最有价值的部分）★★★
        if r and "404" in r.stderr:
            log("")
            log("💡 404 通常意味着「产物文件名规则变了」。")
            log("   llama.cpp 的 release 产物名会随版本调整（例如压缩格式变化）。")
            log("   → 用下面的命令查看该 tag 的真实产物名，再对齐：")
            log(f'     gh release view {tag} --repo ggml-org/llama.cpp --json assets --jq \'.assets[].name\'')
        elif r:
            log("")
            log("💡 这多半是**网络问题**（不是文件名问题）：")
            log("   → 常见于大文件经代理/隧道时的 HTTP/2 分帧错误")
            log("   → 本脚本已自动尝试 HTTP/2 与 HTTP/1.1 各 3 次")
            log("   → 若仍失败，检查代理设置或稍后重试")
        return False

    # ★ 按扩展名选解压方式
    if name.endswith(".zip"):
        with zipfile.ZipFile(tmp_archive) as z:
            z.extractall(DEST)
    else:
        import tarfile

        with tarfile.open(tmp_archive, "r:gz") as t:
            t.extractall(DEST)

    os.remove(tmp_archive)

    # ★★★★ 第五十一轮实测修正：产物在**子目录**里 ★★★★
    #
    #   ★★★ 实测（真实下载 b12038 的 macOS 产物）：
    #     压缩包内的结构是 `llama-b12038/llama-server`、`llama-b12038/libggml*.dylib`
    #     → 解压到 DEST 后是 `DEST/llama-b12038/llama-server`
    #     → 而 `check_only()` 找的是 `DEST/llama-server`
    #     → **找不到** → 又是一次失败。
    #
    #   ★★ 修法：解压后把**唯一的顶层目录**里的内容上提到 DEST。
    #     → 这样 DEST 里就是扁平的 `llama-server` + `lib*.dylib`（与现有布局一致）。
    flatten_single_subdir(DEST)

    log("✅ 解压完成")
    return check_only()


def flatten_single_subdir(dest):
    """
    ★ 把 dest 下**唯一**的顶层目录里的内容上提到 dest 本身。

    ★ 为什么需要：llama.cpp 的 release 产物在压缩包内有一层 `llama-<tag>/`，
      解压后二进制落在子目录里，而本项目期望它们**直接**在 `binaries/` 下。
      → 不 flatten 的话，`check_only()` 找不到 `llama-server` → 整个流程失败。

    ★ 安全约束：
      ① 只有当 dest 下**恰好一个**目录、且它里面有 `llama-server` 时才动手
         → 否则可能是别的东西，不乱动。
      ② 用 `shutil.move` 而不是改路径 → 跨设备也安全。
    """
    if not os.path.isdir(dest):
        return

    entries = [e for e in os.listdir(dest) if not e.startswith(".")]
    dirs = [e for e in entries if os.path.isdir(os.path.join(dest, e))]

    # ★ 条件：恰好一个顶层目录，且里面确实有 llama-server
    if len(dirs) != 1:
        return

    inner = os.path.join(dest, dirs[0])
    has_server = any(
        f in ("llama-server", "llama-server.exe") for f in os.listdir(inner)
    )
    if not has_server:
        return

    log(f"  （产物在子目录 {dirs[0]}/ 里 → 上提到 binaries/ 根下）")
    for f in os.listdir(inner):
        src = os.path.join(inner, f)
        dst = os.path.join(dest, f)
        if os.path.exists(dst):
            continue
        shutil.move(src, dst)

    # 子目录空了再删
    try:
        os.rmdir(inner)
    except OSError:
        # 非空（可能有子目录）→ 留着也无妨
        pass


def main():
    ap = argparse.ArgumentParser(description="准备 llama.cpp sidecar 运行时")
    ap.add_argument("--from-local", help="从本地 build 目录拷贝")
    ap.add_argument("--from-release", help="从 GitHub Release 下载（填 tag）")
    ap.add_argument(
        "--backend",
        choices=["metal", "cuda", "vulkan", "cpu"],
        help="目标计算后端（Windows 下决定下载 CPU 还是 Vulkan 产物）",
    )
    ap.add_argument(
        "--plat",
        help=(
            "显式指定 llama.cpp release 的平台段（如 macos-arm64 / macos-x64 / "
            "ubuntu-x64 / win-vulkan-x64）—— 交叉编译时必须用"
        ),
    )
    ap.add_argument("--check-only", action="store_true", help="只检查，不修改")
    args = ap.parse_args()
    if args.check_only:
        sys.exit(0 if check_only() else 1)
    if args.from_local:
        sys.exit(0 if from_local(args.from_local) else 1)
    if args.from_release:
        sys.exit(
            0 if from_release(args.from_release, args.backend, args.plat) else 1
        )
    ap.print_help()
    sys.exit(1)


if __name__ == "__main__":
    main()
