#!/usr/bin/env python3
"""
★ YAML 解析辅助 —— 给 `test_workflow_yaml.ts` 调用

═══════════════════════════════════════════════════════════════════
【为什么单独成文件，而不是内联在 TS 里】
═══════════════════════════════════════════════════════════════════

★ Node 的 `--experimental-strip-types` 在解析 TS 时，
  **块注释里的反引号会被误判为模板字符串的起点**
  → 报错位置指向几十行之后的地方（真正的元凶在文件开头）
  → 实测踩到过：「Expected ',', got '{'」指向第 178 行，
    真凶其实是第 10 行注释里的反引号。

★ 而把 Python 代码放进 JS 模板字符串里，同样会踩到这个坑
  （嵌套引号 + `${` 会被当作模板表达式）。

★ → **最稳的做法**：Python 单独成文件，TS 只调命令行。
  → 没有嵌套引号 → 没有这类问题。
"""

import json
import sys

import yaml


def main():
    if len(sys.argv) < 2:
        print("用法: parse_yaml.py <file.yml>", file=sys.stderr)
        return 2

    path = sys.argv[1]
    try:
        with open(path, encoding="utf-8") as f:
            doc = yaml.safe_load(f)
    except Exception as e:
        # ★ 错误信息走 stderr，TS 侧能拿到
        print(f"{type(e).__name__}: {e}", file=sys.stderr)
        return 1

    print(json.dumps(doc, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
