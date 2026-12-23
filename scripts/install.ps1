# Native Windows installer for VoxLens ("Doc anh thanh tieng").
# Usage: powershell -ExecutionPolicy Bypass -File scripts\install.ps1
# Requires: Windows 10/11 x64. Installs Node.js LTS + ffmpeg via winget if missing.
$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location -LiteralPath $Root

function Update-PathFromRegistry {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$machine;$user;$env:Path"
}

function Find-Command([string]$Name) {
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Install-WithWinget([string]$Id) {
  $winget = Find-Command "winget"
  if (-not $winget) { return $false }
  Write-Host "Installing $Id with winget..."
  & $winget install --id $Id -e --silent --accept-source-agreements --accept-package-agreements
  return ($LASTEXITCODE -eq 0)
}

Write-Host "== Checking system tools =="

$node = Find-Command "node"
if (-not $node) {
  if (-not (Install-WithWinget "OpenJS.NodeJS.LTS")) {
    Write-Host "Node.js not found and winget install failed. Install Node.js >= 18 manually: https://nodejs.org/" -ForegroundColor Red
    exit 1
  }
  Update-PathFromRegistry
  $node = Find-Command "node"
}
if (-not $node) {
  Write-Host "Node.js not found. Open a new terminal and run this script again." -ForegroundColor Red
  exit 1
}
$nodeVersion = (& node -p "process.versions.node").Trim()
$nodeMajor = [int]$nodeVersion.Split(".")[0]
if ($nodeMajor -lt 18) {
  Write-Host "Node.js is too old ($nodeVersion); need >= 18. Update Node.js and retry." -ForegroundColor Red
  exit 1
}
Write-Host "Node.js: $nodeVersion"

$ffmpeg = Find-Command "ffmpeg"
if (-not $ffmpeg) {
  if (Install-WithWinget "Gyan.FFmpeg") {
    Update-PathFromRegistry
    $ffmpeg = Find-Command "ffmpeg"
  }
}
if (-not $ffmpeg) {
  Write-Host "ffmpeg not found. Install it manually, for example:" -ForegroundColor Red
  Write-Host "  winget install --id Gyan.FFmpeg -e"
  Write-Host "  (or) choco install ffmpeg"
  exit 1
}
Write-Host "ffmpeg: $ffmpeg"

if (-not (Find-Command "curl.exe")) {
  Write-Host "curl.exe not found (included in Windows 10 1803+ / Windows 11)." -ForegroundColor Red
  exit 1
}

if (-not (Find-Command "tesseract")) {
  Write-Host "Warning: Tesseract is not installed. VoxLens still runs with VietOCR, without the OCR fallback."
}

$uv = Find-Command "uv"
if (-not $uv) {
  Write-Host "== Installing uv (Python manager) =="
  Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression
  $uvDir = Join-Path $env:USERPROFILE ".local\bin"
  $env:Path = "$uvDir;$env:Path"
  $uv = Find-Command "uv"
}
if (-not $uv) {
  Write-Host "Could not install uv. Install it manually: https://docs.astral.sh/uv/" -ForegroundColor Red
  exit 1
}
Write-Host "uv: $(& $uv --version)"

function Ensure-Venv([string]$Dir) {
  $py = Join-Path $Root "$Dir\Scripts\python.exe"
  if (-not (Test-Path -LiteralPath $py)) {
    & $uv venv --python 3.13 (Join-Path $Root $Dir) 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Could not create venv $Dir" }
  }
  return $py
}

Write-Host "== Creating Python environments =="
$edgePy = Ensure-Venv ".venv"
$vieneuPy = Ensure-Venv ".venv-vieneu"
$vietocrPy = Ensure-Venv ".venv-vietocr"

function Run-Uv([string[]]$UvArgs) {
  & $uv @UvArgs
  if ($LASTEXITCODE -ne 0) { throw "uv command failed: uv $($UvArgs -join ' ')" }
}

Write-Host "== Installing edge-tts =="
Run-Uv @("pip", "install", "--python", $edgePy, "-r", "requirements-edge.txt")

Write-Host "== Installing VieNeu-TTS (local voices; model ~500MB downloads on first run) =="
Run-Uv @("pip", "install", "--python", $vieneuPy, "-r", "requirements-vieneu.txt")

Write-Host "== Installing OCR: RapidOCR + VietOCR vgg_transformer =="
Run-Uv @("pip", "install", "--python", $vietocrPy, "torch==2.16.0", "torchvision==0.29.2", "--index-url", "https://download.pytorch.org/whl/cpu")
Run-Uv @("pip", "install", "--python", $vietocrPy, "--no-deps", "vietocr==0.3.13")
Run-Uv @("pip", "install", "--python", $vietocrPy, "-r", "requirements-vietocr.txt")

Write-Host "== Installing gTTS (optional last fallback) =="
$gtts = Join-Path $env:USERPROFILE ".local\bin\gtts-cli.exe"
if (-not (Test-Path -LiteralPath $gtts)) {
  & $uv tool install gTTS
  if ($LASTEXITCODE -ne 0) {
    Write-Host "Warning: could not install gTTS; Google fallback voice will be unavailable."
  }
}

Write-Host "== Downloading OCR model and Tesseract data =="
& (Join-Path $PSScriptRoot "download_models.ps1")
if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne $null) { throw "Model download failed" }

Write-Host ""
Write-Host "Installation finished!" -ForegroundColor Green
Write-Host "Run app:   .\start.bat  (or  powershell -ExecutionPolicy Bypass -File .\start.ps1)"
Write-Host "Shortcut:  powershell -ExecutionPolicy Bypass -File .\scripts\create-desktop-shortcut.ps1"
Write-Host "First launch downloads VieNeu-TTS voice model (~500MB) to %USERPROFILE%\.cache\huggingface\."
