#!/usr/bin/env python3
"""
★ 演示 GIF 合成器 —— 把录制的帧序列合成 GIF

═══════════════════════════════════════════════════════════════════
【为什么需要它】
═══════════════════════════════════════════════════════════════════

★ README 里的 GIF 有两个硬约束：
  ① **体积** —— GitHub README 页面里超过 ~10MB 的 GIF 会加载极慢，
     甚至在移动端直接不渲染。→ 必须压到 3~5MB 以内。
  ② **能看清** —— 缩到 700px 宽 + 降色板后，文字必须还能读。

★ 帧率不是越高越好：
  - 太慢（<12fps）→ 操作看起来「一顿一顿」
  - 太快（>24fps）→ 体积暴涨，收益为零
  → 选 **15fps**：动作连贯，且体积可控。

═══════════════════════════════════════════════════════════════════
【压缩策略（按收益排序）】
═══════════════════════════════════════════════════════════════════

① **降采样到 15fps** —— 帧数直接砍掉 ~40%，体积同比例下降。
② **调色板化（256 色）** —— PNG 真彩 → GIF 调色板，体积通常降 60~75%。
③ **相邻帧去重** —— 静止画面（等待期）只保留 1 帧。
   ★ 这一步是关键：录制里有大量「什么都没变」的等待帧，
     去重后体积能再降一大截，而观感完全不变。
④ **尺寸上限** —— 宽度压到 720px（仍足够看清界面文字）。
"""

import json
import os
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
FRAME_DIR = ROOT / "screenshots" / "_frames_demo"
OUT = ROOT / "screenshots" / "demo.gif"

TARGET_FPS = 10
MAX_WIDTH = 720
MAX_FRAMES = 200


def load_frames():
    manifest_path = FRAME_DIR / "manifest.json"
    if not manifest_path.exists():
        sys.exit(f"✗ 找不到 {manifest_path} —— 先跑 node scripts/record-demo.mjs demo")

    manifest = json.loads(manifest_path.read_text())
    frames = []
    for entry in manifest:
        p = Path(entry["file"])
        if p.exists():
            frames.append((p, entry["ts"]))
    if not frames:
        sys.exit("✗ 一帧都没有")
    return frames


def dedupe_and_downsample(frames):
    """
    ★★★ **变化驱动**的取帧（不是时间驱动） ★★★

    ════════════════════════════════════════════════════════════════════
    【为什么不能按时间降采样】
    ════════════════════════════════════════════════════════════════════

    ★ 实测踩到的坑：录制的帧间隔只有 ~20ms（每 220ms 抓一次，
      但 screencast 也会推帧），而 15fps 的降采样窗口是 67ms
      → **相邻两帧落在同一个视觉状态** → 两者像素几乎相同
      → 再经过去重 → 大量帧被丢弃 → **12 秒的演示只剩 3.2 秒**。

    ★★ 根因：**帧率不是「每秒几张」，是「每秒几个『新的状态』」**。
      界面在等待时没有新状态 → 按时间取帧只会得到一堆重复画面。
      → 正确做法：**按视觉变化取帧**，再把每帧的停留时长设成目标帧率。

    ════════════════════════════════════════════════════════════════════
    【做法】
    ════════════════════════════════════════════════════════════════════

    ① 逐帧算「变化量」= 与前一帧的像素差异比例
    ② 变化量 > 阈值 → 是「新状态」→ 保留
    ③ 保留帧的 duration 统一设为 1/TARGET_FPS 秒
       （这样每张「有意义的画面」停留时间一致 → 观感匀速）
    """
    if not frames:
        return []

    # ── ① 逐帧算变化量 ──
    sigs = []
    for path, _ in frames:
        with Image.open(path) as im:
            small = im.convert("L").resize((64, 64))
            sigs.append(list(small.getdata()))

    def diff(a, b):
        """平均绝对差（0~255）→ 归一化到 0~1。"""
        total = 0
        for x, y in zip(a, b):
            total += abs(x - y)
        return total / (len(a) * 255)

    # ── ② 按变化量选帧（自适应阈值） ──
    #
    # ★★★★ 实测数据（96 帧的真实录制）★★★★：
    #   变化量呈**三峰分布**（不是双峰！）：
    #     · 峰 A  ~0.00046 → 静止 / 亚像素级微动
    #     · 峰 B  ~0.00128 → **轻微滚动**（真实变化，不能丢）
    #     · 峰 C  0.0098 ~ 0.0892 → 卡片出现 / 大幅滚动（真实变化）
    #
    # ★★★ 踩过的坑（记录下来，别再犯）：
    #   ① 按「中位数 × K」取阈值 → 中位数 0.00092，×2 = 0.0018
    #      → **恰好落在峰 B 之上** → 峰 B 被整段滤掉 → 只剩 5 帧。
    #   ② 按「中位数 × 10」→ 0.0092 → **压在峰 C 下沿** → 同样只剩 5 帧。
    #   → 结论：**中位数不是好基准**，因为分布严重偏斜。
    #
    # ★ 正确做法：用**峰 A 的上界**做基准 ——
    #   峰 A 是「什么都没变」的静止帧，它的量级最稳定。
    #   取「变化量 < 0.0008 的那一段的最大值」→ 再乘 1.4 留出余量。
    #   → 阈值会稳稳落在峰 A 之上、峰 B 之下 → 两档真实变化都被保留。
    diffs = [diff(sigs[i], sigs[i - 1]) for i in range(1, len(frames))]
    if not diffs:
        return [(frames[0][0], frames[0][1])]

    static_diffs = [d for d in diffs if d < 0.0008]
    if static_diffs:
        base = max(static_diffs)
    else:
        base = min(diffs)
    threshold = base * 1.4
    print(
        f"· 静止帧变化量上界 {base:.5f} → 阈值 {threshold:.5f}"
        f"（变化量分布 {sorted(set(round(d, 5) for d in diffs))[:5]} …）"
    )

    kept = [(frames[0][0], frames[0][1])]
    for i in range(1, len(frames)):
        if diffs[i - 1] > threshold:
            kept.append((frames[i][0], frames[i][1]))

    # ── ③ 帧数上限（均匀抽稀，保持时序观感） ──
    if len(kept) > MAX_FRAMES:
        step = len(kept) / MAX_FRAMES
        kept = [kept[int(i * step)] for i in range(MAX_FRAMES)]

    return kept


def main():
    frames = load_frames()
    print(f"· 原始帧 {len(frames)}")

    kept = dedupe_and_downsample(frames)
    print(f"· 降采样+去重后 {len(kept)}")

    images = []
    for path, _ in kept:
        with Image.open(path) as im:
            rgb = im.convert("RGB")
            if rgb.width > MAX_WIDTH:
                new_h = int(rgb.height * MAX_WIDTH / rgb.width)
                rgb = rgb.resize((MAX_WIDTH, new_h), Image.LANCZOS)
            images.append(rgb)

    if not images:
        sys.exit("✗ 去重后没有帧")

    # ── ③ 调色板化 ──
    #   ★ 用「统一调色板」而不是每帧独立调色板：
    #     独立调色板会让相邻帧抖动（GIF 的经典毛病），
    #     统一调色板则色彩稳定 —— 观感更专业。
    base = images[0].convert("P", palette=Image.ADAPTIVE, colors=128)
    palette = base.getpalette()
    paletted = []
    for im in images:
        p = im.convert("P", palette=Image.ADAPTIVE, colors=128)
        p.putpalette(palette)
        paletted.append(p)

    # ★★ 时长**不再用真实时间戳** ★★
    #
    #   原因：录制里夹着大量「界面没变」的等待时间。
    #   若按真实间隔给 duration，等待期会变成「一张图卡住好几秒」
    #   → 观感像 PPT，而不是软件在动。
    #   → 统一用目标帧率的停留时间 → **匀速、可预期**。
    durations = [int(1000 / TARGET_FPS)] * len(paletted)

    out_path = str(OUT)
    paletted[0].save(
        out_path,
        save_all=True,
        append_images=paletted[1:],
        duration=durations,
        loop=0,
        optimize=True,
        disposal=2,
    )

    size_mb = os.path.getsize(out_path) / 1024 / 1024
    print(f"✓ {OUT}")
    print(f"  尺寸 {paletted[0].width}x{paletted[0].height}")
    print(f"  帧数 {len(paletted)}")
    print(f"  时长 {sum(durations) / 1000:.1f} 秒")
    print(f"  体积 {size_mb:.2f} MB")

    if size_mb > 6:
        print("⚠ 体积超过 6MB —— README 里加载会偏慢，考虑降 TARGET_FPS 或 MAX_WIDTH")


if __name__ == "__main__":
    main()
