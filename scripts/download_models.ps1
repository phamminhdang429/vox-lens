# Download the VietOCR model and Tesseract fallback data on Windows.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\download_models.ps1 [-Force]
param([switch]$Force)

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

function Get-FileSize([string]$Path) {
  if (Test-Path -LiteralPath $Path) {
    return (Get-Item -LiteralPath $Path).Length
  }
  return 0
}

function Fetch([string]$Url, [string]$Dest, [long]$MinBytes = 1) {
  if (-not $Force -and (Get-FileSize $Dest) -ge $MinBytes) {
    Write-Host "Already present: $Dest"
    return
  }
  $dir = Split-Path -Parent $Dest
  if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $tmp = "$Dest.part"
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  Write-Host "Downloading: $Url"
  & curl.exe -fL --retry 3 --retry-delay 2 --connect-timeout 20 -o $tmp $Url
  if ($LASTEXITCODE -ne 0) { throw "Download failed: $Url" }
  Move-Item -LiteralPath $tmp -Destination $Dest -Force
  $size = Get-FileSize $Dest
  if ($size -lt $MinBytes) {
    throw "Downloaded file is too small ($size bytes): $Dest"
  }
  Write-Host "Saved: $Dest ($size bytes)"
}

if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) {
  throw "curl.exe was not found. Windows 10 1803+ or Windows 11 includes it."
}

# VietOCR vgg_transformer (Apache-2.0) - Vietnamese text recognizer.
Fetch "https://vocr.vn/data/vietocr/vgg_transformer.pth" `
  (Join-Path $Root "models\vietocr\vgg_transformer.pth") 50000000

# tessdata_fast for Tesseract (fallback only).
Fetch "https://github.com/tesseract-ocr/tessdata_fast/raw/main/vie.traineddata" `
  (Join-Path $Root "tessdata\vie.traineddata") 100000
Fetch "https://github.com/tesseract-ocr/tessdata_fast/raw/main/eng.traineddata" `
  (Join-Path $Root "tessdata\eng.traineddata") 100000

Write-Host "Models are ready."
