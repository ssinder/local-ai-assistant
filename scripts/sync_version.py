#!/usr/bin/env python3
"""
★ 版本号同步器 —— 把根目录 `VERSION` 推到各处配置（第五十一轮新增）

═══════════════════════════════════════════════════════════════════
【为什么需要它】
═══════════════════════════════════════════════════════════════════

★ 版本号原本**手写在三处**：
  ① app/package.json
  ② app/src-tauri/tauri.conf.json
  ③ app/src-tauri/Cargo.toml
  → 改一处忘两处 → **安装包显示的版本与 tag 对不上**
  → 而且**没有任何测试能发现**（所以配了 `test_version_sync.ts` 守卫）

★ 本脚本是**单向**的：VERSION → 三处。
  → 方向唯一 = 不可能有「两个源互相覆盖」的死循环。

═══════════════════════════════════════════════════════════════════
【用法】
═══════════════════════════════════════════════════════════════════

    python3 scripts/sync_version.py           # 从 VERSION 同步到各处
    python3 scripts/sync_version.py --check   # 只检查不修改（CI 用）
"""

import json
import re
import sys
from pathlib import Path

# ★★ Windows 上 stdout 默认 cp1252 → 打印 ✓ 会抛 UnicodeEncodeError ★★
#   （实测：这个脚本在 CI 的 version job 里跑 → 崩 → 整个 job 失败）
# → import 即生效（见 utf8_stdout.py 的说明）
sys.path.insert(0, str(Path(__file__).resolve().parent))
import utf8_stdout  # noqa: E402  （导入即生效）

# ★ 显式调用一次 —— 不依赖「import 即生效」这种隐晦行为
#   （守卫会检查这一行；import 副作用不该是唯一保障）
utf8_stdout.force_utf8()

ROOT = Path(__file__).resolve().parent.parent
VERSION_FILE = ROOT / "VERSION"

PKG_JSON = ROOT / "app" / "package.json"
TAURI_JSON = ROOT / "app" / "src-tauri" / "tauri.conf.json"
CARGO_TOML = ROOT / "app" / "src-tauri" / "Cargo.toml"
LOCK_JSON = ROOT / "app" / "package-lock.json"


def read_canonical() -> str:
    raw = VERSION_FILE.read_text().strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+", raw):
        sys.exit(f"✗ VERSION 文件格式不合法：「{raw}」—— 必须是 x.y.z 且不带 v 前缀")
    return raw


def sync_json(path: Path, version: str, check_only: bool) -> bool:
    """同步 JSON 里的 version 字段（保留原格式）。"""
    original = path.read_text()
    doc = json.loads(original)
    if doc.get("version") == version:
        return True

    if check_only:
        print(f"✗ {path.relative_to(ROOT)} 的 version 是 {doc.get('version')}，应为 {version}")
        return False

    # ★ 只替换 version 这一行，保留其余格式与缩进
    updated = re.sub(
        r'("version"\s*:\s*)"[^"]*"',
        lambda m: f'{m.group(1)}"{version}"',
        original,
        count=1,
    )
    path.write_text(updated)
    print(f"✓ 已更新 {path.relative_to(ROOT)} → {version}")
    return True


def sync_package_lock(path: Path, version: str, check_only: bool) -> bool:
    """
    同步 package-lock.json —— ★ **两处**，且不能碰依赖包的版本。

    ★★ 实测踩到的两个坑：
      ① 只改第一处 → 守卫抓到 `packages[""].version` 仍是旧值
      ② 改成「替换所有 version」→ **把依赖包的版本也改了**
         （`uglify-js` 的版本被写成 0.1.1）→ 锁文件直接损坏。

    → 正确做法：**结构化解析后按路径精确写回**，
      再用 json.dump 序列化（lock 文件是机器生成的，格式由 npm 管，
      我们只需要它「内容正确」）。
    """
    original = path.read_text()
    doc = json.loads(original)

    top = doc.get("version")
    root = (doc.get("packages") or {}).get("", {}).get("version")

    if top == version and root == version:
        return True

    if check_only:
        print(
            f"✗ {path.relative_to(ROOT)} 的 version：顶层={top} 根包={root}，应为 {version}"
        )
        return False

    doc["version"] = version
    packages = doc.get("packages")
    if isinstance(packages, dict) and isinstance(packages.get(""), dict):
        packages[""]["version"] = version

    path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
    print(f"✓ 已更新 {path.relative_to(ROOT)} → {version}（顶层 + 根包条目）")
    return True


def sync_cargo(path: Path, version: str, check_only: bool) -> bool:
    original = path.read_text()
    m = re.search(r'^version\s*=\s*"([^"]+)"', original, re.M)
    if m and m.group(1) == version:
        return True

    if check_only:
        print(f"✗ {path.relative_to(ROOT)} 的 version 是 {m.group(1) if m else '缺失'}，应为 {version}")
        return False

    # ★ 只替换**顶层** version（第一个匹配就是顶层，因为 workspace 段的 version 在后面）
    updated = re.sub(
        r'^version\s*=\s*"[^"]*"',
        f'version = "{version}"',
        original,
        count=1,
        flags=re.M,
    )
    path.write_text(updated)
    print(f"✓ 已更新 {path.relative_to(ROOT)} → {version}")
    return True


def main():
    check_only = "--check" in sys.argv
    version = read_canonical()

    ok = True
    ok &= sync_json(PKG_JSON, version, check_only)
    ok &= sync_json(TAURI_JSON, version, check_only)
    ok &= sync_cargo(CARGO_TOML, version, check_only)
    # ★ package-lock 由 npm 管理，但顶层与根包条目必须一致 → `npm ci` 才不 complain
    ok &= sync_package_lock(LOCK_JSON, version, check_only)

    if check_only:
        if not ok:
            sys.exit(1)
        print(f"✓ 所有版本号与 VERSION（{version}）一致")
        return

    print(f"✓ 版本号已同步到 {version}")


if __name__ == "__main__":
    main()
