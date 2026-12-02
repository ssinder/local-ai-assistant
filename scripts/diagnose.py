#!/usr/bin/env python3
"""
★ 环境诊断器 —— 一条命令说清「你的机器能不能跑、跑起来是什么样」

═══════════════════════════════════════════════════════════════════
【为什么需要它】
═══════════════════════════════════════════════════════════════════

★ 本项目当前最大的空白是 **Windows 真机零验收**。
   而 Windows 恰好是「纯核显 PC」用户最多的平台 ——
   也是本项目声称「8GB 也能跑」的唯一未验证战场。

★ 但现状是：**想帮忙验证的人不知道该测什么、怎么测**。
   → 让他手动跑一堆命令、贴一堆乱码 → **没人愿意测**。

★ 所以这个脚本做三件事：
   ① 采集环境（系统 / 内存 / CPU / GPU / 运行时 / 模型）
   ② 判定「能不能跑」（按产品同一套档位规则）
   ③ **生成一段可直接粘贴进 issue 的 Markdown 报告**

★ 判据：诊断结论必须与产品**用同一套规则** ——
   否则会出现「诊断说能跑、产品说跑不动」→ 用户更困惑。
   → 档位判定见下方 `judge_tier()`，与 `hw.rs` 的 `DeviceProfile` 语义一致。

═══════════════════════════════════════════════════════════════════
【用法】
═══════════════════════════════════════════════════════════════════

    python3 scripts/diagnose.py                 # 完整诊断
    python3 scripts/diagnose.py --model <路径>   # 额外探测指定 gguf
    python3 scripts/diagnose.py --markdown      # 只输出可粘贴的 Markdown

★ 隐私：只采集**数值与版本**，不采集路径、不采集文件内容、
  不采集用户目录名 → 可以放心贴到公开 issue。
"""

import argparse
import json
import os
import platform
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# ★ 档位规则 —— 与 app/src-tauri/src/hw.rs 的 DeviceProfile 语义一致
#   （4GB 最小 / 8GB 推荐 / 16GB+ 舒适）
TIER_RULES = [
    # (阈值GB, 档位名, 可跑模型档, 描述)
    (16, "performance", "large (9B)", "可以跑 4B 模型，速度与质量都比较好"),
    (8, "balanced", "medium (4B)", "主流配置，2B 模型流畅运行"),
    (6, "minimal", "small (2B)", "能跑，但速度偏慢"),
    (0, "too_small", "tiny (0.8B)", "内存紧张，勉强能用"),
]

MODEL_TIERS = {
    "0.8b": {"bytes": 532 * 1024 * 1024, "ram": 1.5, "name": "Qwen3.5-0.8B Q4_K_M"},
    "2b": {"bytes": 1280 * 1024 * 1024, "ram": 2.0, "name": "Qwen3.5-2B Q4_K_M"},
    "4b": {"bytes": 2740 * 1024 * 1024, "ram": 3.5, "name": "Qwen3.5-4B Q4_K_M"},
}


def run(cmd, timeout=20):
    """跑一条命令，返回 (ok, 输出)。"""
    try:
        p = subprocess.run(
            cmd, capture_output=True, text=True, timeout=timeout,
            shell=isinstance(cmd, str),
        )
        return p.returncode == 0, (p.stdout + p.stderr).strip()
    except Exception as e:
        return False, str(e)


def total_memory_gb():
    """总物理内存（GB）。"""
    try:
        if sys.platform == "darwin":
            ok, out = run("sysctl -n hw.memsize")
            if ok:
                return round(int(out.strip()) / 1024**3, 1)
        elif sys.platform.startswith("win"):
            ok, out = run(
                'powershell -NoProfile -Command '
                '"(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory"'
            )
            if ok:
                return round(int(out.strip()) / 1024**3, 1)
        else:
            ok, out = run("grep MemTotal /proc/meminfo")
            if ok:
                kb = int(re.search(r"MemTotal:\s+(\d+)", out).group(1))
                return round(kb / 1024**2, 1)
    except Exception:
        pass
    return None


def available_memory_gb():
    """当前可用内存（GB）—— 波动大，只作参考不作判定依据。"""
    try:
        if sys.platform == "darwin":
            ok, out = run("vm_stat")
            if ok:
                page = int(re.search(r"page size of (\d+)", out).group(1))
                free = int(re.search(r"Pages free:\s+(\d+)", out).group(1))
                return round(free * page / 1024**3, 1)
        elif sys.platform.startswith("win"):
            ok, out = run(
                'powershell -NoProfile -Command '
                '"[math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1MB,1)"'
            )
            if ok:
                return float(out.strip())
        else:
            ok, out = run("grep MemAvailable /proc/meminfo")
            if ok:
                kb = int(re.search(r"MemAvailable:\s+(\d+)", out).group(1))
                return round(kb / 1024**2, 1)
    except Exception:
        pass
    return None


def judge_tier(total_gb):
    """按总内存判定档位 —— 与产品同一套规则。"""
    if total_gb is None:
        return None, None, None
    for threshold, tier, model_tier, desc in TIER_RULES:
        if total_gb >= threshold:
            return tier, model_tier, desc
    return None, None, None


def size_tier_label(size_gb):
    """按体积归到模型档位（0.8B / 2B / 4B…）。"""
    if size_gb < 1.0:
        return "0.8B 档"
    if size_gb < 2.0:
        return "2B 档"
    if size_gb < 3.5:
        return "4B 档"
    return "更大档位"


def detect_gpu():
    """探测 GPU / 加速后端。返回 (描述, 加速类型)。"""
    if sys.platform == "darwin":
        ok, out = run("system_profiler SPDisplaysDataType")
        if ok:
            names = re.findall(r"Chipset Model:\s*(.+)", out)
            if names:
                return ", ".join(n.strip() for n in names), "Metal（苹果芯片加速）"
        return "未探测到", "未知"

    if sys.platform.startswith("win"):
        # ★ Windows 侧最容易出问题的地方：界面说 Vulkan，实际可能只有 CPU
        ok, out = run(
            'powershell -NoProfile -Command '
            '"Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name }"'
        )
        if ok and out.strip():
            gpus = [l.strip() for l in out.splitlines() if l.strip()]
            desc = ", ".join(gpus)
            # ★ 判定是不是纯核显 —— 这是本项目最关心的 Windows 情形
            has_dedicated = any(
                k in desc.lower() for k in ("nvidia", "geforce", "radeon rx", "rtx", "gtx")
            )
            accel = "独显（可用 CUDA/Vulkan）" if has_dedicated else "核显（需 Vulkan，Windows 11 自带 runtime）"
            return desc, accel
        return "未探测到", "未知"

    ok, out = run("lspci")
    if ok:
        names = re.findall(r"VGA compatible controller: (.+)", out)
        if names:
            return ", ".join(n.strip() for n in names), "Vulkan/OpenGL"
    return "未探测到", "未知"


def find_sidecar():
    """找 llama-server 二进制（本地构建产物 or 已下载的）。"""
    candidates = [
        ROOT / "app" / "src-tauri" / "binaries" / "llama-server",
        ROOT / "app" / "src-tauri" / "binaries" / "llama-server.exe",
    ]
    for c in candidates:
        if c.exists():
            return c
    found = shutil.which("llama-server")
    return Path(found) if found else None


def probe_backends(binary):
    """★ 用 `--list-devices` 探测真实后端（不是 `--version`，那个没有 backends 段）。"""
    if not binary:
        return None, None
    ok, out = run([str(binary), "--list-devices"])
    if not ok:
        return None, None

    text = out.upper()
    idx = text.find("AVAILABLE DEVICES:")
    section = text[idx:] if idx >= 0 else text

    devices = []
    for backend, prefix in [("Metal", "MTL"), ("Vulkan", "VULKAN"), ("CUDA", "CUDA")]:
        if prefix in section:
            devices.append(backend)
    if not devices:
        devices = ["CPU"]

    # ★ 提取具体设备名
    names = re.findall(r"^\s{2,}(\S+):\s*(.+)$", out, re.M)
    detail = "; ".join(f"{n}: {d.strip()}" for n, d in names[:4]) if names else ""
    return devices, detail


def find_models():
    """在项目根目录与常见位置找 gguf。"""
    found = []
    for pattern in ("*.gguf",):
        for p in ROOT.glob(pattern):
            found.append(p)
    models_dir = ROOT / "models"
    if models_dir.exists():
        found.extend(models_dir.glob("*.gguf"))
    return found


def main():
    ap = argparse.ArgumentParser(description="本地 AI 助手 环境诊断器")
    ap.add_argument("--model", help="额外探测指定的 gguf 模型文件")
    ap.add_argument("--markdown", action="store_true", help="只输出可粘贴的 Markdown")
    args = ap.parse_args()

    info = {}

    # ── 系统 ──
    info["os"] = f"{platform.system()} {platform.release()}"
    info["arch"] = platform.machine()
    info["python"] = platform.python_version()

    # ── 内存 ──
    total = total_memory_gb()
    avail = available_memory_gb()
    info["mem_total"] = total
    info["mem_avail"] = avail

    # ── CPU ──
    info["cpu_cores"] = os.cpu_count()

    # ── GPU ──
    gpu_desc, accel = detect_gpu()
    info["gpu"] = gpu_desc
    info["accel"] = accel

    # ── 运行时 ──
    sidecar = find_sidecar()
    info["sidecar"] = str(sidecar.relative_to(ROOT)) if sidecar and ROOT in sidecar.parents else (str(sidecar) if sidecar else None)
    if sidecar:
        ok, ver = run([str(sidecar), "--version"])
        m = re.search(r"version:\s*(.+)", ver)
        info["sidecar_version"] = m.group(1).strip() if m else ("可用" if ok else "存在但无法运行")
        backends, detail = probe_backends(sidecar)
        info["backends"] = backends
        info["backend_detail"] = detail
    else:
        info["sidecar_version"] = None
        info["backends"] = None
        info["backend_detail"] = None

    # ── 模型 ──
    models = []
    extra = Path(args.model) if args.model else None
    if extra and extra.exists():
        models.append(extra)
    models.extend(find_models())
    model_list = []
    for m in models[:8]:
        size_gb = round(m.stat().st_size / 1024**3, 2)
        # ★★ 隐私：只报**尺寸档位**，不报文件名 ★★
        #   文件名可能含用户信息（如「张三-简历-模型.gguf」），而这份报告
        #   是要贴到**公开 issue** 里的。
        #   → 只保留「体积 + 属于哪一档」，文件名一律丢弃。
        model_list.append({"size_gb": size_gb, "tier": size_tier_label(size_gb)})
    info["models"] = model_list

    # ── 判定 ──
    tier, model_tier, tier_desc = judge_tier(total)
    info["tier"] = tier
    info["model_tier"] = model_tier
    info["tier_desc"] = tier_desc

    # ★ 能不能跑：后端可用 + 内存够 + 有模型
    problems = []
    if sidecar is None:
        problems.append("缺少 llama-server 运行时 → 跑 `python3 scripts/setup_sidecar_binaries.py --from-release b12038`")
    elif info["backends"] is not None and "CPU" in info["backends"] and len(info["backends"]) == 1:
        problems.append("只检测到 CPU 后端 → 加速不可用，速度会明显变慢（请确认下载的是带加速支持的产物）")
    if total is not None and total < 4:
        problems.append(f"总内存 {total} GB 低于最低要求 4 GB")
    if not model_list:
        # ★★ 隐私约束：这条建议里**不能出现 .gguf 文件名** ★★
        #
        #   ★★★ 实测踩到的守卫报警（CI 上）：
        #     `✗ 输出里没有模型文件名（只应报档位与体积）`
        #   ★ 根因：CI 上没有模型文件 → 走「没找到模型」分支
        #     → 那条建议里写了具体的模型文件名 → 守卫判红。
        #   ★★ 但守卫是**对的**：这份报告要贴进**公开 issue**，
        #     文件名可能含用户信息（有人会把自己的名字写进模型文件名）。
        #   → 修法：建议里只说「怎么下」，**不写具体文件名**。
        problems.append(
            "没有找到 gguf 模型 → 跑 `python3 scripts/fetch_model.py Qwen/Qwen3.5-2B-GGUF "
            "<文件名> ./models/`（文件名见 README 的「快速开始」）"
        )

    info["problems"] = problems
    info["verdict"] = "✅ 可以跑" if not problems else "⚠️ 有问题需要先处理"

    # ── 输出 ──
    if args.markdown:
        print(to_markdown(info))
    else:
        print(to_console(info))
    return 0


def to_console(info):
    L = []
    L.append("=" * 52)
    L.append("  本地 AI 助手 · 环境诊断")
    L.append("=" * 52)
    L.append("")
    L.append(f"【系统】{info['os']} ({info['arch']})")
    L.append(f"【内存】总计 {info['mem_total']} GB / 当前可用 {info['mem_avail']} GB")
    L.append(f"【CPU】{info['cpu_cores']} 核")
    L.append(f"【显卡】{info['gpu']}")
    L.append(f"【加速】{info['accel']}")
    L.append(f"【档位】{info['tier']}（可跑 {info['model_tier']}）— {info['tier_desc']}")
    L.append("")
    L.append(f"【运行时】{info['sidecar'] or '缺失'}")
    L.append(f"         版本 {info['sidecar_version'] or '-'}")
    L.append(f"         后端 {', '.join(info['backends']) if info['backends'] else '-'}")
    if info.get("backend_detail"):
        L.append(f"         设备 {info['backend_detail']}")
    L.append("")
    if info["models"]:
        L.append("【模型】")
        for m in info["models"]:
            L.append(f"         {m['tier']}  {m['size_gb']} GB")
    else:
        L.append("【模型】无")
    L.append("")
    L.append("-" * 52)
    L.append(f"【结论】{info['verdict']}")
    for p in info["problems"]:
        L.append(f"  · {p}")
    if not info["problems"]:
        L.append("  下一步：打开应用 → 检测配置 → 开始使用")
    L.append("-" * 52)
    L.append("")
    L.append("把这段贴进 issue 能帮我们更快定位问题：")
    L.append("  python3 scripts/diagnose.py --markdown")
    return "\n".join(L)


def to_markdown(info):
    L = []
    L.append("### 环境信息（自动生成）")
    L.append("")
    L.append("| 项 | 值 |")
    L.append("|---|---|")
    L.append(f"| 系统 | {info['os']} ({info['arch']}) |")
    L.append(f"| 总内存 | {info['mem_total']} GB |")
    L.append(f"| 当前可用内存 | {info['mem_avail']} GB |")
    L.append(f"| CPU 核数 | {info['cpu_cores']} |")
    L.append(f"| 显卡 | {info['gpu']} |")
    L.append(f"| 加速类型 | {info['accel']} |")
    L.append(f"| 档位判定 | {info['tier']}（可跑 {info['model_tier']}） |")
    L.append(f"| llama-server | {info['sidecar_version'] or '缺失'} |")
    L.append(f"| 实际后端 | {', '.join(info['backends']) if info['backends'] else '-'} |")
    if info.get("backend_detail"):
        L.append(f"| 设备明细 | {info['backend_detail']} |")
    if info["models"]:
        models = ", ".join(f"{m['tier']} {m['size_gb']} GB" for m in info["models"])
        L.append(f"| 模型 | {models} |")
    L.append(f"| **结论** | **{info['verdict']}** |")
    if info["problems"]:
        L.append("")
        L.append("**发现的问题：**")
        for p in info["problems"]:
            L.append(f"- {p}")
    L.append("")
    L.append("<details><summary>复现命令</summary>")
    L.append("")
    L.append("```")
    L.append("python3 scripts/diagnose.py --markdown")
    L.append("```")
    L.append("")
    L.append("</details>")
    return "\n".join(L)


if __name__ == "__main__":
    sys.exit(main())
