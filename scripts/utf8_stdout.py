#!/usr/bin/env python3
"""
★ 强制 stdout/stderr 用 UTF-8 —— 供所有 Python 脚本 import

═══════════════════════════════════════════════════════════════════
【为什么需要】
═══════════════════════════════════════════════════════════════════

★ Windows 的 `sys.stdout` 默认编码是 **cp1252**（不是 UTF-8）。
   本项目的脚本日志里有 ✅ ❌ 💡 ★ → 等字符
   → `print()` 直接抛 `UnicodeEncodeError`
   → ★ 注意：**连「打印日志」这一步都会崩**，
     所以这不是「日志显示不好看」，是「**脚本根本跑不完**」。

★★★ 实测（GitHub Actions 的 Windows runner）：
       UnicodeEncodeError: 'charmap' codec can't encode characters
       in position 0-1: character maps to <undefined>
   → `setup_sidecar_binaries.py` 因此在 CI 上直接失败。

═══════════════════════════════════════════════════════════════════
【修法】
═══════════════════════════════════════════════════════════════════

★ 把 stdout / stderr 重配为 UTF-8，且用 `errors="replace"` 兜底
  → 即使还有别的字符漏网，也只是显示成 `?`，而**不会让脚本崩掉**。

★★ 为什么用 `replace` 而不是 `strict`：
  → **日志永远不该让流程失败**。
  → 这是判据：「展示层不能抛错」的同族原则。

═══════════════════════════════════════════════════════════════════
【用法】
═══════════════════════════════════════════════════════════════════

    import utf8_stdout
    utf8_stdout.force_utf8()

★ 或者直接 `from utf8_stdout import force_utf8; force_utf8()`
"""

import os
import sys


def force_utf8() -> bool:
    """
    把 stdout / stderr 切到 UTF-8。

    ★ 返回是否成功切换（False = 用了兜底方案）。
    """
    ok = True
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name, None)
        if stream is None:
            continue
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            # ★ Python < 3.7 或被包装过的流 → 退而求其次：改环境变量
            #   （对后续的 subprocess 也有用）
            ok = False
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (ValueError, OSError):
            ok = False
    return ok


def force_utf8_env() -> None:
    """★ 兜底：设置环境变量，让**子进程**也用 UTF-8。"""
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")


# ★ 模块加载时自动执行 → import 即生效
force_utf8()
force_utf8_env()


if __name__ == "__main__":
    # 自检：打印各种字符，验证不崩
    print("✓ UTF-8 自检：✅ ❌ 💡 ★ → ·")
    print(f"stdout 编码：{sys.stdout.encoding}")
