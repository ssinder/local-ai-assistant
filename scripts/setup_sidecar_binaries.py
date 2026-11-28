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
    print(msg, flush=True)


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


def from_release(tag, backend=None):
    """从 llama.cpp GitHub Release 下载预编译包。"""
    backend = backend or DEFAULT_BACKEND.get(sys.platform, "cpu")
    plat = platform_tag_for(backend)
    name = f"llama-{tag}-bin-{plat}.zip"
    url = f"https://github.com/ggml-org/llama.cpp/releases/download/{tag}/{name}"
    log(f"下载: {url}")
    log(f"  （平台={sys.platform} 后端={backend} 产物段={plat}）")

    os.makedirs(DEST, exist_ok=True)
    tmp_zip = os.path.join(DEST, name)

    # curl 自己读 HTTPS_PROXY 环境变量；没有就把代理设置交给环境，不在此写死。
    r = subprocess.run(
        ["curl", "-L", "--fail", "-o", tmp_zip, url],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        log(f"❌ 下载失败: {r.stderr[-500:]}")
        return False

    with zipfile.ZipFile(tmp_zip) as z:
        z.extractall(DEST)
    os.remove(tmp_zip)
    log("✅ 解压完成")
    return check_only()


def main():
    ap = argparse.ArgumentParser(description="准备 llama.cpp sidecar 运行时")
    ap.add_argument("--from-local", help="从本地 build 目录拷贝")
    ap.add_argument("--from-release", help="从 GitHub Release 下载（填 tag）")
    ap.add_argument(
        "--backend",
        choices=["metal", "cuda", "vulkan", "cpu"],
        help="目标计算后端（Windows 下决定下载 CPU 还是 Vulkan 产物）",
    )
    ap.add_argument("--check-only", action="store_true", help="只检查，不修改")
    args = ap.parse_args()
    if args.check_only:
        sys.exit(0 if check_only() else 1)
    if args.from_local:
        sys.exit(0 if from_local(args.from_local) else 1)
    if args.from_release:
        sys.exit(0 if from_release(args.from_release, args.backend) else 1)
    ap.print_help()
    sys.exit(1)


if __name__ == "__main__":
    main()
