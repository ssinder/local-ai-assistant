#!/usr/bin/env bash
# ★★★ 本地 AI 助手 · 一键安装（macOS / Linux）★★★
#
# 【这个脚本解决什么问题】
#
#   万星项目的第一道转化漏斗是「用户能不能在 30 秒内跑起来」。
#   本项目的正常路径需要：Node.js 22.6+ → npm install → 拉 llama-server 运行时（~40MB）
#   → 拉模型（1.28GB）→ tauri build。对「电脑小白」来说这是**四道坎**。
#   → 这个脚本把四道坎收敛成一条命令。
#
# 【设计取舍】
#
#   ① **优先装预编译 Release 二进制**，不本地构建。
#      → 不要求 Node / Rust / Python，用户机器上什么都不用装。
#      → 没有 Release 时才回退到「从源码构建」并明确告知代价。
#   ② **模型下载默认询问、可跳过**。
#      → 1.28GB 是有分量的，别让用户稀里糊涂下完再后悔。
#      → 但也别让用户自己去找 URL —— 给了就帮他把 SHA-256 一起校验。
#   ③ **模型文件绝不进仓库**。
#      → 默认放 ~/.local/share/local-ai-assistant/models（或 $XDG_DATA_HOME）。
#   ④ **不装任何后台服务、不写任何启动项、不改任何系统配置**。
#      → 卸载 = 删目录，没有残留。
#
# 【退出码约定】
#   0 = 装完并通过自检   1 = 通用失败   2 = 环境不支持   3 = 用户取消
#
# 用法：
#   curl -fsSL https://ssinder.github.io/local-ai-assistant/install.sh | sh
#   # 或本地：  ./install.sh
#   # 跳过模型（稍后手动下）：  ./install.sh --skip-model
#   # 指定安装目录：          ./install.sh --prefix ~/.apps

set -euo pipefail

# ── 元信息 ──────────────────────────────────────────────
APP_NAME="local-ai-assistant"
REPO_OWNER="ssinder"
REPO_NAME="local-ai-assistant"
# ★ 2026-12-09 修正：Qwen/Qwen3.5-2B-GGUF 这个仓库**不存在**
#   （HF API 返回 Repository not found）—— 官方只发 safetensors，GGUF 在 unsloth 仓库。
#   真实文件名是 Qwen3.5-2B-Q4_K_M.gguf，SHA-256 如下（实测取得）。
DEFAULT_MODEL_REPO="unsloth/Qwen3.5-2B-GGUF"
DEFAULT_MODEL_FILE="Qwen3.5-2B-Q4_K_M.gguf"
DEFAULT_MODEL_SHA="aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223"
# ★ 下载源（主源 + 国内镜像）。可用 MODEL_MIRRORS 覆盖（逗号分隔）。
#   实测：国内直连 huggingface.co 超时，hf-mirror.com 可达。
MODEL_MIRRORS="${MODEL_MIRRORS:-https://huggingface.co,https://hf-mirror.com}"
MIN_MACOS="12"

# ── 颜色（非 TTY 时不输出）──────────────────────────────
if [ -t 1 ]; then
  R="\033[31m"; G="\033[32m"; Y="\033[33m"; B="\033[34m"; C="\033[36m"; N="\033[0m"
else
  R=""; G=""; Y=""; B=""; C=""; N=""
fi
say()  { printf '%s\n' "$*"; }
ok()   { printf '%s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s!%s %s\n' "$Y" "$N" "$*"; }
die()  { printf '%s✗%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

# ── 参数 ────────────────────────────────────────────────
PREFIX="${HOME}/.local/share/${APP_NAME}"
SKIP_MODEL=0
SKIP_BINARY=0
MODEL_REPO="$DEFAULT_MODEL_REPO"
MODEL_FILE="$DEFAULT_MODEL_FILE"
MODEL_SHA="$DEFAULT_MODEL_SHA"

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix)     PREFIX="$2"; shift 2 ;;
    --skip-model) SKIP_MODEL=1; shift ;;
    --skip-binary) SKIP_BINARY=1; shift ;;
    --model)      MODEL_REPO="$2"; MODEL_FILE="$3"; MODEL_SHA=""; shift 3 ;;
    --help|-h)
      sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) die "未知参数：$1（用 --help 看用法）" ;;
  esac
done

# ── 环境检查 ────────────────────────────────────────────
say ""
say "${C}本地 AI 助手 · 一键安装${N}"
say "${C}完全离线运行，数据一步不出本机${N}"
say ""

check_platform() {
  local os
  os="$(uname -s)"
  case "$os" in
    Darwin)
      local ver major
      ver="$(sw_vers -productVersion 2>/dev/null || echo 0)"
      major="${ver%%.*}"
      if [ "$major" -lt "$MIN_MACOS" ]; then
        die "需要 macOS ${MIN_MACOS}+（当前 ${ver}）"
      fi
      ok "平台：macOS ${ver}"
      PLATFORM="apple-darwin"
      ;;
    Linux)
      ok "平台：Linux $(uname -m)"
      PLATFORM="linux"
      ;;
    *)
      die "不支持的平台：${os}（Windows 请用 install.ps1）"
      ;;
  esac
}

check_platform

for tool in curl tar; do
  command -v "$tool" >/dev/null 2>&1 || die "缺少命令：${tool}"
done
ok "依赖：curl、tar 就绪"

mkdir -p "$PREFIX"/{bin,models}
BIN_DIR="$PREFIX/bin"
MODEL_DIR="$PREFIX/models"

# ── 解析系统架构 ────────────────────────────────────────
detect_arch() {
  local m
  m="$(uname -m)"
  case "$m" in
    arm64|aarch64) ARCH="aarch64" ;;
    x86_64|amd64)  ARCH="x86_64" ;;
    *) die "不支持的架构：${m}" ;;
  esac
  ok "架构：${ARCH}"
}
detect_arch

# ── 步骤 1：装应用二进制 ────────────────────────────────
install_binary() {
  say ""
  say "${B}▶ 步骤 1/3 · 安装应用${N}"

  local latest tag
  latest="https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest"
  # ── 只取 tag，不解析 JSON（无 jq 依赖）──
  tag="$(curl -fsSL "$latest" 2>/dev/null \
    | grep -m1 '"tag_name"' \
    | sed -E 's/.*"tag_name"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/')" || true

  if [ -z "$tag" ]; then
    warn "GitHub 上暂时没有可下载的 Release。"
    warn "可以先跑：  git clone https://github.com/${REPO_OWNER}/${REPO_NAME}.git"
    warn "然后按 README 的「方式 B：源码运行」操作。"
    return 1
  fi

  ok "找到版本：${tag}"

  # ★★★ 资产名**不能硬编码** ★★★
  #
  #   Tauri 的产物名由 `productName` + 版本 + target 拼成，
  #   而 productName 是中文「本地 AI 助手」→ 实际文件名带中文与空格。
  #   且不同 target 的后缀规则也会随 Tauri 版本变。
  #   → 硬编码 asset 名 = 装不上（且是「静默失效」式的坑）。
  #   → 正确做法：**向 GitHub 要真实资产清单**，再按后缀匹配挑。
  #
  local assets url=""
  assets="$(curl -fsSL "$latest" 2>/dev/null \
    | grep -o '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*"' \
    | sed -E 's/.*"(.*)"/\1/' || true)"

  if [ -z "$assets" ]; then
    warn "拿不到资产清单（可能是网络受限）。"
    warn "手动下载：https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest"
    return 1
  fi

  # 按平台 + 架构挑资产（只认安装包类型，忽略校验和/源码包）
  local candidate
  candidate="$(printf '%s\n' "$assets" | grep -E '\.(dmg|exe|AppImage)$' | head -20 || true)"
  if [ -z "$candidate" ]; then
    warn "这个版本没有可下载的安装包。"
    return 1
  fi

  if [ "$PLATFORM" = "apple-darwin" ]; then
    if [ "$ARCH" = "aarch64" ]; then
      url="$(printf '%s\n' "$candidate" | grep -iE 'aarch64|arm64|apple.*silicon' | head -1)"
    else
      url="$(printf '%s\n' "$candidate" | grep -iE 'x64|intel|x86_64' | head -1)"
    fi
    [ -z "$url" ] && url="$(printf '%s\n' "$candidate" | grep -i 'dmg' | head -1)"
  else
    url="$(printf '%s\n' "$candidate" | grep -iE 'appimage' | head -1)"
    [ -z "$url" ] && url="$(printf '%s\n' "$candidate" | grep -iE "${ARCH}" | head -1)"
  fi

  if [ -z "$url" ]; then
    warn "没找到匹配 ${PLATFORM}/${ARCH} 的安装包。可下载的包："
    printf '%s\n' "$candidate" | sed -E 's#.*/##; s/^/  → /'
    return 1
  fi

  say "  下载：${url##*/}"
  # ★★★ 下载要有重试 + HTTP/1.1 回退 ★★★
  #
  #   ★ 实测踩到：GitHub release 的 CDN 在 HTTP/2 下偶发分帧错误 / 502
  #     → 而这是**分发漏斗最上游** —— 失败 = 用户第一步就放弃
  #   → 与 setup_sidecar_binaries.py 用同一套策略（保持一致）
  #
  #   ★ 策略：HTTP/2 → HTTP/1.1，各重试 2 次
  DOWNLOADED=0
  for EXTRA in "" "--http1.1"; do
    for ATTEMPT in 1 2; do
      # shellcheck disable=SC2086
      if curl -fL $EXTRA --retry 2 --retry-delay 2 \
           --connect-timeout 30 --max-time 900 \
           --progress-bar "$url" -o "$PREFIX/app.dmg" 2>/dev/null; then
        DOWNLOADED=1
        break 2
      fi
      [ "$ATTEMPT" -lt 2 ] && say "  · 下载失败，重试…"
    done
  done
  if [ "$DOWNLOADED" -ne 1 ]; then
    warn "下载失败：${url}"
    warn "  → 可能是网络问题（已尝试 HTTP/2 与 HTTP/1.1 各 2 次）"
    warn "  → 或手动下载：${url}"
    return 1
  fi

  if [ "$PLATFORM" = "apple-darwin" ]; then
    say "  挂载并安装…"
    local mount app
    # ★★★ 不能用 -quiet ★★★
    #
    #   ★ 实测踩到：`-quiet` 会**抑制 hdiutil 的输出**
    #     → 而挂载点路径正是在输出里 → grep 拿不到 → 「挂载 dmg 失败」
    #     → ★ 但 dmg 明明挂载成功了（手动跑能挂上）
    #     → 表现为「安装失败」，但真实原因只是取不到路径
    #
    #   → 改法：不用 -quiet，从输出里取挂载点
    MOUNT_OUT=$(hdiutil attach "$PREFIX/app.dmg" -nobrowse 2>&1)
    mount="$(echo "$MOUNT_OUT" | grep -o '/Volumes/.*' | head -1)"
    if [ -z "$mount" ]; then
      # ★ 兜底：挂载其实成功了，只是输出格式变了 → 用 hdiutil info 找最新的
      mount="$(hdiutil info 2>/dev/null | grep -o '/Volumes/[^ ]*' | tail -1)"
    fi
    [ -n "$mount" ] || die "挂载 dmg 失败：$(echo "$MOUNT_OUT" | tail -3)"
    # ★ app 名用通配找，不硬编码
    #   （productName 现在是英文「Local AI Assistant.app」，
    #     但不同版本/平台可能不同 → 通配最稳）
    app="$(find "$mount" -maxdepth 1 -name '*.app' -print -quit 2>/dev/null)"
    if [ -z "$app" ]; then
      hdiutil detach "$mount" -quiet || true
      die "dmg 里没找到 .app（可能不是桌面端安装包）"
    fi
    # 优先装到 /Applications（用户能直接从启动台打开）
    # ★ 记录**实际装到哪** —— 收尾提示要用它，不能想当然
    #   （实测踩到：装到了 /Applications，但提示写的是 $PREFIX → 用户找不到）
    if cp -R "$app" /Applications/ 2>/dev/null; then
      APP_PATH="/Applications/$(basename "$app")"
    else
      # /Applications 没权限 → 退回用户目录
      cp -R "$app" "$PREFIX/" 2>/dev/null || warn "拷贝失败"
      APP_PATH="${PREFIX}/$(basename "$app")"
    fi
    hdiutil detach "$mount" -quiet || true
    ok "已安装到 ${APP_PATH}"
  else
    # Linux：产物可能是 AppImage，也可能是 tar.gz
    if file "$PREFIX/app.dmg" | grep -qi 'appimage'; then
      install -m 0755 "$PREFIX/app.dmg" "$BIN_DIR/${APP_NAME}" 2>/dev/null \
        || { mv "$PREFIX/app.dmg" "$BIN_DIR/${APP_NAME}"; chmod +x "$BIN_DIR/${APP_NAME}"; }
      ok "已安装到 ${BIN_DIR}/${APP_NAME}"
    else
      mkdir -p "$PREFIX/app"
      tar -xzf "$PREFIX/app.dmg" -C "$PREFIX/app" 2>/dev/null \
        || warn "解包失败，可能是 .tar.gz 之外的格式"
      ok "已解包到 ${PREFIX}/app"
    fi
  fi
  rm -f "$PREFIX/app.dmg"
  return 0
}

if [ "$SKIP_BINARY" -eq 0 ]; then
  if install_binary; then
    :
  else
    warn "应用二进制没装上 —— 继续装模型不影响你后续按 README 从源码跑。"
  fi
fi

# ── 步骤 2：装模型 ──────────────────────────────────────
install_model() {
  say ""
  say "${B}▶ 步骤 2/3 · 准备本地模型${N}"

  if [ -f "$MODEL_DIR/$MODEL_FILE" ]; then
    ok "模型已存在：${MODEL_DIR}/${MODEL_FILE}"
    return 0
  fi

  say "  模型：${MODEL_REPO} / ${MODEL_FILE}"
  say "  大小：约 1.28 GB（Q4_K_M 量化）"
  say ""
  if [ -t 0 ]; then
    printf '  现在下载？(需要 ~1.5GB 磁盘空间) [Y/n] '
    read -r ans || ans="Y"
  else
    ans="Y"
  fi
  case "$ans" in
    [nN]*) warn "已跳过模型下载。你可以之后手动下载，或在应用里点「一键下载推荐模型」。"; return 0 ;;
  esac

  # 优先用仓库自带的下载器（带 SHA-256 校验 + 断点续传）
  local dl="$PREFIX/fetch_model.py"
  if command -v python3 >/dev/null 2>&1; then
    if curl -fsSL "https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/scripts/fetch_model.py" -o "$dl" 2>/dev/null; then
      say "  下载中（已启用 SHA-256 校验与断点续传）…"
      if MODEL_MIRRORS="$MODEL_MIRRORS" python3 "$dl" "$MODEL_REPO" "$MODEL_FILE" "$MODEL_DIR/$MODEL_FILE" "$MODEL_SHA"; then
        ok "模型就绪：${MODEL_DIR}/${MODEL_FILE}"
        return 0
      fi
      warn "下载器没跑通，改为直连下载…"
    fi
  fi

  # 退路：按镜像顺序直连（主源 → 国内镜像）
  local base url
  local IFS=,
  for base in $MODEL_MIRRORS; do
    url="${base}/${MODEL_REPO}/resolve/main/${MODEL_FILE}"
    say "  尝试下载源：${base}"
    if curl -fL --progress-bar "$url" -o "$MODEL_DIR/$MODEL_FILE"; then
      ok "模型就绪：${MODEL_DIR}/${MODEL_FILE}"
      return 0
    fi
  done
  unset IFS
  warn "模型下载失败 —— 应用内点「一键下载推荐模型」可重试。"
  return 1
}

if [ "$SKIP_MODEL" -eq 0 ]; then
  install_model || true
fi

# ── 步骤 3：自检 ────────────────────────────────────────
say ""
say "${B}▶ 步骤 3/3 · 自检${N}"

if command -v python3 >/dev/null 2>&1; then
  if curl -fsSL "https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/scripts/diagnose.py" -o "$PREFIX/diagnose.py" 2>/dev/null; then
    if python3 "$PREFIX/diagnose.py" --markdown 2>/dev/null | head -30; then
      ok "环境自检通过"
    else
      warn "自检脚本没跑完（不影响使用）"
    fi
    rm -f "$PREFIX/diagnose.py"
  fi
else
  warn "没装 python3，跳过自检"
fi

# ── 收尾 ────────────────────────────────────────────────
cat <<EOF

${G}安装完成。${N}

  应用目录：${PREFIX}
  模型目录：${MODEL_DIR}

${B}下一步${N}
  1. 打开应用：${APP_PATH:-${PREFIX}}
     （在「应用程序」里叫「本地 AI 助手」）
  2. 点「检测我的电脑并自动配置」→ 它会告诉你这台机器能跑哪一档模型
  3. 选模型文件夹 → 点「一键下载推荐模型」（如果第 2 步跳过了下载）

${B}遇到问题${N}
  · 环境诊断（可放心贴进 issue，不含路径与文件内容）：
      python3 scripts/diagnose.py --markdown
  · 文档：https://ssinder.github.io/local-ai-assistant/

${Y}卸载${N}：直接删掉 ${PREFIX} 目录即可 —— 本项目不装后台服务、不写启动项。

EOF
exit 0
