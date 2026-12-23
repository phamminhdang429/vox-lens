# Create a Desktop shortcut and Start Menu shortcut for VoxLens on Windows.
$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Wsh = New-Object -ComObject WScript.Shell

$Desktop = [Environment]::GetFolderPath("Desktop")
$Programs = [Environment]::GetFolderPath("Programs")
$MenuDir = Join-Path $Programs "VoxLens"
New-Item -ItemType Directory -Force -Path $MenuDir | Out-Null

$Target = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Root\start.ps1`""

foreach ($dir in @($Desktop, $MenuDir)) {
  $path = Join-Path $dir "VoxLens.lnk"
  $lnk = $Wsh.CreateShortcut($path)
  $lnk.TargetPath = $Target
  $lnk.Arguments = $Arguments
  $lnk.WorkingDirectory = $Root
  $lnk.Description = "VoxLens - Doc anh thanh tieng"
  $lnk.Save()
  Write-Host "Created: $path"
}
