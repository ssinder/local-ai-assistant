# ★★★ 本地 AI 助手 · 一键安装（Windows）★★★
#
# 【与 install.sh 的分工】
#
#   两个脚本**必须保持行为一致** —— 否则就是「文档说 A、脚本做 B」的老毛病。
#   → 事实守卫 test_install_scripts.ts 会检查两边关键步骤是否对齐。
#
# 【Windows 特有的取舍】
#
#   ① **不要求管理员权限**：装到 %LOCALAPPDATA%\Programs，不写注册表启动项。
#   ② **不装任何服务、不改防火墙、不装 Defender 排除项**。
#   ③ **NSIS 安装包静默安装**：/S 标志，标准 Tauri 行为。
#   ④ **Vulkan 后端**：Windows 核显走 Vulkan，CPU 作为回退 —— 脚本自动选，不让用户选。
#
# 用法：
#   irm https://ssinder.github.io/local-ai-assistant/install.ps1 | iex
#   # 或本地：  .\install.ps1
#   # 跳过模型：  .\install.ps1 -SkipModel
#   # 指定目录：  .\install.ps1 -Prefix "$env:LOCALAPPDATA\Programs\LocalAI"

[CmdletBinding()]
param(
  [string]$Prefix = "$env:LOCALAPPDATA\Programs\LocalAI",
  [switch]$SkipModel,
  [switch]$SkipBinary,
  # ★ 2026-12-09 修正：Qwen/Qwen3.5-2B-GGUF 这个仓库**不存在**
  #   （HF API 返回 Repository not found）—— 官方只发 safetensors，GGUF 在 unsloth 仓库。
  #   真实文件名是 Qwen3.5-2B-Q4_K_M.gguf，SHA-256 如下（实测取得）。
  [string]$ModelRepo = 'unsloth/Qwen3.5-2B-GGUF',
  [string]$ModelFile = 'Qwen3.5-2B-Q4_K_M.gguf',
  [string]$ModelSha  = 'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223'
)

# ★ 下载源（主源 + 国内镜像）。可用 $env:MODEL_MIRRORS 覆盖（逗号分隔）。
#   实测：国内直连 huggingface.co 超时，hf-mirror.com 可达。
$ModelMirrors = if ($env:MODEL_MIRRORS) { $env:MODEL_MIRRORS } else { 'https://huggingface.co,https://hf-mirror.com' }

$ErrorActionPreference = 'Stop'
$RepoOwner = 'ssinder'
$RepoName  = 'local-ai-assistant'

function Write-Ok($m)   { Write-Host "✓ $m" -ForegroundColor Green }
function Write-Warn($m) { Write-Host "! $m" -ForegroundColor Yellow }
function Die($m)        { Write-Host "✗ $m" -ForegroundColor Red; exit 1 }

Write-Host ''
Write-Host '本地 AI 助手 · 一键安装' -ForegroundColor Cyan
Write-Host '完全离线运行，数据一步不出本机' -ForegroundColor Cyan
Write-Host ''

# ── 平台检查 ────────────────────────────────────────────
if (-not ($IsWindows -or $env:OS -eq 'Windows_NT')) {
  Die '此脚本仅适用于 Windows。macOS / Linux 请用 install.sh'
}
Write-Ok '平台：Windows'

if ([System.Environment]::OSVersion.Version.Major -lt 10) {
  Die '需要 Windows 10 或更高版本'
}

foreach ($t in @('curl.exe','tar.exe')) {
  if (-not (Get-Command $t -ErrorAction SilentlyContinue)) {
    Die "缺少命令：$t（请更新 Windows 10/11 系统）"
  }
}
Write-Ok '依赖：curl、tar 就绪'

# ── 架构检查 ────────────────────────────────────────────
$arch = $env:PROCESSOR_ARCHITECTURE
if ($arch -eq 'ARM64') {
  Die '暂不支持 Windows ARM64（构建产物为 x64）'
}
if ($arch -eq 'x86') {
  Die '不支持 32 位 Windows'
}
Write-Ok '架构：x64'

$BinDir    = Join-Path $Prefix 'bin'
$ModelDir  = Join-Path $Prefix 'models'
New-Item -ItemType Directory -Force -Path $BinDir, $ModelDir | Out-Null

# ── 步骤 1：装应用 ──────────────────────────────────────
if (-not $SkipBinary) {
  Write-Host ''
  Write-Host '▶ 步骤 1/3 · 安装应用' -ForegroundColor Blue

  try {
    $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$RepoOwner/$RepoName/releases/latest" `
                             -Headers @{ 'User-Agent' = 'local-ai-assistant-installer' }
    $tag = $rel.tag_name
  } catch {
    Write-Warn "拿不到最新版本信息：$($_.Exception.Message)"
    $tag = $null
  }

  if (-not $tag) {
    Write-Warn 'GitHub 上暂时没有可下载的 Release。'
    Write-Warn "可以先跑：git clone https://github.com/$RepoOwner/$RepoName.git"
    $tag = $null
  } else {
    Write-Ok "找到版本：$tag"
    # ★ 资产名不硬编码 —— Tauri 的 dmg/exe 名含 productName（中文）与版本
    $asset = $rel.assets | Where-Object {
      $_.name -match '\.exe$' -and $_.name -notmatch 'setup'
    } | Select-Object -First 1
    if (-not $asset) {
      $asset = $rel.assets | Where-Object { $_.name -match '\.exe$' } | Select-Object -First 1
    }

    if (-not $asset) {
      Write-Warn '这个版本没有可下载的安装包。'
    } else {
      $exePath = Join-Path $Prefix 'installer.exe'
      Write-Host "  下载：$($asset.name)"
      try {
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $exePath -UseBasicParsing
        Write-Ok '下载完成，开始静默安装…'
        # ★ Tauri NSIS 静默标志；/D 必须是最后一个参数且无引号
        $installDir = $Prefix -replace '\\','\\'
        $proc = Start-Process -FilePath $exePath -ArgumentList "/S" -Wait -PassThru
        if ($proc.ExitCode -eq 0) {
          Write-Ok "已安装（退出码 0）"
        } else {
          Write-Warn "安装器退出码：$($proc.ExitCode) —— 可能需要手动运行"
          Write-Warn "安装包保留在：$exePath"
        }
        Remove-Item $exePath -ErrorAction SilentlyContinue
      } catch {
        Write-Warn "下载或安装失败：$($_.Exception.Message)"
      }
    }
  }
}

# ── 步骤 2：装模型 ──────────────────────────────────────
if (-not $SkipModel) {
  Write-Host ''
  Write-Host '▶ 步骤 2/3 · 准备本地模型' -ForegroundColor Blue

  $modelPath = Join-Path $ModelDir $ModelFile
  if (Test-Path $modelPath) {
    Write-Ok "模型已存在：$modelPath"
  } else {
    Write-Host "  模型：$ModelRepo / $ModelFile"
    Write-Host '  大小：约 1.28 GB（Q4_K_M 量化）'
    Write-Host ''
    $ans = Read-Host '  现在下载？(需要 ~1.5GB 磁盘空间) [Y/n]'
    if ($ans -match '^(n|N|no|No|NO)$') {
      Write-Warn '已跳过模型下载。应用里点「一键下载推荐模型」可重试。'
    } else {
      # 优先用仓库自带的下载器（SHA-256 校验 + 断点续传）
      $dl = Join-Path $Prefix 'fetch_model.py'
      $python = Get-Command python -ErrorAction SilentlyContinue
      if (-not $python) { $python = Get-Command python3 -ErrorAction SilentlyContinue }
      $fetched = $false
      if ($python) {
        try {
          Invoke-WebRequest -Uri "https://raw.githubusercontent.com/$RepoOwner/$RepoName/main/scripts/fetch_model.py" `
                            -OutFile $dl -UseBasicParsing
          Write-Host '  下载中（已启用 SHA-256 校验与断点续传）…'
          $env:MODEL_MIRRORS = $ModelMirrors
          & $python.Source $dl $ModelRepo $ModelFile $modelPath $ModelSha
          if ($LASTEXITCODE -eq 0) { $fetched = $true }
        } catch { Write-Warn "下载器不可用，改为直连下载…" }
      }
      if (-not $fetched) {
        # ★ 退路：按镜像顺序直连（主源 → 国内镜像）
        foreach ($base in ($ModelMirrors -split ',')) {
          $base = $base.Trim().TrimEnd('/')
          if (-not $base) { continue }
          $url = "$base/$ModelRepo/resolve/main/$ModelFile"
          Write-Host "  尝试下载源：$base"
          try {
            Invoke-WebRequest -Uri $url -OutFile $modelPath -UseBasicParsing
            $fetched = $true
            break
          } catch {
            Write-Warn "该源失败：$($_.Exception.Message)"
          }
        }
      }
      if ($fetched) { Write-Ok "模型就绪：$modelPath" }
    }
  }
}

# ── 步骤 3：自检 ────────────────────────────────────────
Write-Host ''
Write-Host '▶ 步骤 3/3 · 自检' -ForegroundColor Blue

$python = Get-Command python -ErrorAction SilentlyContinue
if (-not $python) { $python = Get-Command python3 -ErrorAction SilentlyContinue }
if ($python) {
  $diag = Join-Path $Prefix 'diagnose.py'
  try {
    Invoke-WebRequest -Uri "https://raw.githubusercontent.com/$RepoOwner/$RepoName/main/scripts/diagnose.py" `
                      -OutFile $diag -UseBasicParsing
    & $python.Source $diag --markdown
    Write-Ok '环境自检完成'
    Remove-Item $diag -ErrorAction SilentlyContinue
  } catch {
    Write-Warn '自检脚本没跑完（不影响使用）'
  }
} else {
  Write-Warn '没装 Python，跳过自检'
}

# ── 收尾 ────────────────────────────────────────────────
Write-Host ''
Write-Host '安装完成。' -ForegroundColor Green
Write-Host "  安装目录：$Prefix"
Write-Host "  模型目录：$ModelDir"
Write-Host ''
Write-Host '下一步' -ForegroundColor Blue
Write-Host '  1. 从「开始菜单」打开「本地 AI 助手」'
Write-Host '  2. 点「检测我的电脑并自动配置」→ 它会告诉你这台机器能跑哪一档模型'
Write-Host '  3. 选模型文件夹 → 点「一键下载推荐模型」（如果第 2 步跳过了下载）'
Write-Host ''
Write-Host '遇到问题' -ForegroundColor Blue
Write-Host '  · 环境诊断（可放心贴进 issue）：python scripts\diagnose.py --markdown'
Write-Host '  · 文档：https://ssinder.github.io/local-ai-assistant/'
Write-Host ''
Write-Host '卸载：直接删掉上面的安装目录即可 —— 本项目不装后台服务、不写启动项。' -ForegroundColor Yellow
Write-Host ''
exit 0
