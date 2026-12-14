$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
. (Join-Path $Root 'tools\env.ps1')
powershell -NoProfile -ExecutionPolicy Bypass -File spikes\rtl\build-b.ps1
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$failed = 0
foreach ($browser in 'chrome', 'edge') {
    node spikes/rtl/run-radio.mjs $browser synthetic 6
    if ($LASTEXITCODE -ne 0) { $failed = $LASTEXITCODE }
}
node spikes/rtl/raw-node.mjs 5
if ($LASTEXITCODE -ne 0) { $failed = $LASTEXITCODE }
exit $failed
