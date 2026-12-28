# Install/check desktop GPU bridge. No admin, no firewall changes.
$ErrorActionPreference = "Continue"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
foreach ($d in @("inbox","inbox\done","inbox\failed","outbox")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $Root $d) | Out-Null
  Write-Host "PASS folder $d"
}
try {
  $s = Invoke-RestMethod -Uri "http://127.0.0.1:8188/system_stats" -TimeoutSec 5
  Write-Host "PASS ComfyUI API http://127.0.0.1:8188"
} catch { Write-Host "FAIL ComfyUI API not reachable - start Comfy Desktop first" }
$py = Get-Command py -ErrorAction SilentlyContinue
if ($py) { Write-Host "PASS py launcher" } else { Write-Host "FAIL py launcher not found - install Python 3.11+" }
Write-Host ""
Write-Host "Start watcher:"
Write-Host "  cd `"$Root`""
Write-Host "  py bridge\watcher.py"
Write-Host "Self-test (no GPU):  py bridge\watcher.py --selftest"
