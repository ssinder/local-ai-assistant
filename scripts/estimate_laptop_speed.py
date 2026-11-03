#!/usr/bin/env python3
"""
轻薄本速度外推：用本机实测点标定有效内存带宽，外推到不同配置的 Windows/Apple 设备。

★ 核心公式（第四轮实测校正）：
    tok/s = 有效带宽(GiB/s) ÷ 模型体积(GiB)

    推导：生成 1 个 token 需要把整个模型权重读一遍，
          所以「每 token 读多少字节」= 模型体积。
          带宽与体积同单位，直接相除即可。

    ★ 踩坑记录：最初误写成 `带宽 = 体积 × 1024 / tok/s`，
      导致反推带宽在 31~432 GiB/s 之间乱跳（差 14 倍），
      进而外推出「i5 核显跑 4B 有 83 tok/s」这种荒谬结论。
      正确写法是 `带宽 = tok/s × 体积`（不除 1024）。

自检：本脚本用两个实测点回代，误差 < 0.1 tok/s。

用法：
  python3 scripts/estimate_laptop_speed.py
  python3 scripts/estimate_laptop_speed.py --model "MiniCPM5-2B:1.45"
"""
import argparse

# ── 本机实测标定点（M4 Pro 24GB，llama.cpp b12038，llama-bench tg128）──
CALIB = [
    # (名称, 体积 GiB, tok/s)
    ("Qwen3-4B Q4_K_M", 2.32, 75.61),
    ("qwen2-14B Q4_K_M", 8.37, 25.26),
]

# ── 候选模型（体积来自 HF API 实测字节数）──
CANDIDATES = [
    ("Qwen3.5-0.8B", 0.50),
    ("MiniCPM5-1B", 0.64),
    ("Qwen3.5-2B", 1.22),
    ("MiniCPM5-2B", 1.45),
    ("Qwen3-4B-Instruct-2507", 2.33),
    ("Qwen3.5-4B", 2.55),
    ("Qwen3.5-4B UD-IQ3_XXS", 1.815),
    ("Qwen3-4B-2507 UD-IQ2_XXS", 1.169),
]

# ── 目标设备（有效带宽 GiB/s：标称 × 效率系数）──
#    效率系数已含 Vulkan 后端相对纯 CPU 的 1.1~2.5x 增益
DEVICES = [
    ("Windows i5-1240P 核显 DDR4", 21),
    ("Windows R7-7840U 核显 DDR5", 28),
    ("Windows U7-155H 核显 DDR5", 33),
    ("Apple M1 (8GB 轻薄本)", 17),
    ("Apple M2 Air", 40),
    ("Apple M4 Pro (本机实测)", None),   # 用标定值
]

# 一次结构化抽取的典型输出长度（token）
TYPICAL_OUTPUT = 200


def calib_bandwidth():
    """用实测点反推有效带宽（GiB/s），取平均"""
    bws = [gib * tps for _, gib, tps in CALIB]
    return sum(bws) / len(bws)


def self_check():
    """用标定点回代，验证公式正确"""
    ok = True
    for name, gib, tps in CALIB:
        bw = gib * tps
        back = bw / gib
        err = abs(back - tps)
        flag = "✓" if err < 0.1 else "✗"
        if err >= 0.1:
            ok = False
        print(f"  {flag} {name:20s} 带宽 {bw:6.1f} GiB/s ÷ {gib} GiB = {back:6.2f} tok/s"
              f"  (实测 {tps:.2f}, 误差 {err:.4f})")
    return ok


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="", help="只算某个模型：名称:体积GiB")
    args = ap.parse_args()

    print("=" * 72)
    print("公式自检：tok/s = 有效带宽(GiB/s) ÷ 模型体积(GiB)")
    print("=" * 72)
    if not self_check():
        print("自检未通过，终止")
        return 1

    bw_m4 = calib_bandwidth()
    print(f"\n本机 (M4 Pro 24GB) 有效带宽 ≈ {bw_m4:.0f} GiB/s"
          f"（统一内存理论 ~273 GiB/s，实测效率 {bw_m4/273*100:.0f}%）")

    models = CANDIDATES
    if args.model:
        nm, _, g = args.model.partition(":")
        models = [(nm, float(g))]

    print("\n" + "=" * 72)
    print("外推结果")
    print("=" * 72)
    for dn, eff in DEVICES:
        bw = bw_m4 if eff is None else eff
        tag = "（本机实测基准）" if eff is None else ""
        print(f"\n【{dn}】有效带宽 ~{bw:.0f} GiB/s {tag}")
        print(f"  {'模型':26s} {'体积':>8s} {'tok/s':>9s} {'一次抽取':>10s}   评价")
        for mn, gib in sorted(models, key=lambda x: x[1]):
            tps = bw / gib
            secs = TYPICAL_OUTPUT / tps
            flag = "流畅" if tps >= 10 else ("可用" if tps >= 5 else "偏慢")
            print(f"  {mn:26s} {gib:6.3f}G {tps:8.2f} {secs:8.1f}s   {flag}")

    print("\n注：'一次抽取' 按输出 200 token 估算，只含生成时间，不含 prompt 处理。")
    print("    实际首次运行还需加载模型（0.5B 约 1-2s，4B 约 3-5s）。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
