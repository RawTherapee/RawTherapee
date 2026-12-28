# install-check.ps1 - PASS/FAIL environment check for the GPU sidecar.
# Usage: powershell -ExecutionPolicy Bypass -File install-check.ps1 [-ComfyRoot D:\AI\ComfyUI_windows_portable]
param([string]$ComfyRoot = "D:\AI\ComfyUI_windows_portable")
$script:fail = 0
function Check($name, $ok, $detail) {
  if ($ok) { Write-Host "PASS  $name  $detail" }
  else { Write-Host "FAIL  $name  $detail"; $script:fail++ }
}
# GPU
$smi = & nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader 2>$null
Check "nvidia-smi" ($LASTEXITCODE -eq 0) "$smi"
Check "RTX 50-series (Blackwell)" ($smi -match "RTX 50") "needs CUDA 12.8+ PyTorch build"
# Python (system, for bridge watcher - stdlib only)
$py = & py --version 2>$null; if (-not $py) { $py = & python --version 2>$null }
Check "python" ([bool]$py) "$py"
# ComfyUI folders
Check "ComfyUI root" (Test-Path $ComfyRoot) $ComfyRoot
Check "run_nvidia_gpu.bat" (Test-Path "$ComfyRoot\run_nvidia_gpu.bat") ""
Check "ComfyUI-GGUF node" (Test-Path "$ComfyRoot\ComfyUI\custom_nodes\ComfyUI-GGUF") "git clone city96/ComfyUI-GGUF"
# Models (either old or new folder names)
$models = @(
  @("flux1-kontext-dev-Q4_K_S.gguf", @("unet","diffusion_models")),
  @("t5-v1_1-xxl-encoder-Q4_K_S.gguf", @("clip","text_encoders")),
  @("clip_l.safetensors", @("clip","text_encoders")),
  @("ae.safetensors", @("vae")),
  @("sd_xl_base_1.0.safetensors", @("checkpoints")),
  @("sd_xl_inpainting_0.1.safetensors", @("diffusion_models","unet"))
)
foreach ($m in $models) {
  $found = $null
  foreach ($d in $m[1]) {
    $p = "$ComfyRoot\ComfyUI\models\$d\$($m[0])"
    if (Test-Path $p) { $found = "{0} ({1:N1} GB)" -f $p, ((Get-Item $p).Length/1GB) }
  }
  Check "model $($m[0])" ([bool]$found) "$found"
}
# Bridge folders (relative to this script)
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
foreach ($d in @("inbox","outbox","bridge","workflows")) {
  Check "folder $d" (Test-Path "$root\$d") ""
}
# ComfyUI port (only if running)
try {
  $r = Invoke-WebRequest -Uri "http://127.0.0.1:8188/system_stats" -TimeoutSec 3 -UseBasicParsing
  Check "ComfyUI API 127.0.0.1:8188" ($r.StatusCode -eq 200) "running"
} catch { Check "ComfyUI API 127.0.0.1:8188" $false "not running (start run_nvidia_gpu.bat)" }
Write-Host ""
if ($script:fail -eq 0) { Write-Host "ALL PASS" } else { Write-Host "$script:fail FAIL - see README.md" }
exit $script:fail
