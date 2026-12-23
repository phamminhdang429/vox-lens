# Start VoxLens on Windows and open it in a standalone app window.
# Usage: .\start.ps1            (start server if needed, then open app)
#        .\start.ps1 -NoBrowser (start server only)
param([switch]$NoBrowser)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $Root

$Port = if ($env:PORT) { $env:PORT } else { "8787" }
$Url = "http://127.0.0.1:$Port"

function Test-Server {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri "$Url/api/health" -TimeoutSec 2
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

if (Test-Server) {
  Write-Host "Server is already running at $Url"
} else {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    Write-Host "Node.js not found. Run scripts\install.ps1 first." -ForegroundColor Red
    exit 1
  }
  $outLog = Join-Path $Root "server.log"
  $errLog = Join-Path $Root "server.err.log"
  $serverArgs = "`"$Root\server.mjs`""
  $proc = Start-Process -FilePath $node -ArgumentList $serverArgs -WorkingDirectory $Root `
    -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
  Set-Content -LiteralPath (Join-Path $Root "server.pid") -Value $proc.Id -Encoding ascii

  $ready = $false
  for ($i = 0; $i -lt 80; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-Server) { $ready = $true; break }
    if ($proc.HasExited) { break }
  }
  if (-not $ready) {
    Write-Host "Server failed to start. See server.log and server.err.log." -ForegroundColor Red
    exit 1
  }
  Write-Host "Server started at $Url (log: server.log)"
}

if (-not $NoBrowser) {
  $candidates = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
  )
  $browser = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if ($browser) {
    Start-Process -FilePath $browser -ArgumentList "--app=$Url"
  } else {
    Start-Process $Url
  }
}
