$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
. (Join-Path $Root 'tools\env.ps1')
$Src = Join-Path $Root 'third_party\dsd-neo-wt\rtl'
$Build = Join-Path $Root 'build\wasm\rtl-dsdneo'
$Out = Join-Path $Root 'build\wasm\rtl-web'
$Log = Join-Path $PSScriptRoot 'build-b.log'
Start-Transcript -Path $Log -Force | Out-Null
try {
    $ErrorActionPreference = 'Continue'
    powershell -NoProfile -ExecutionPolicy Bypass -File spikes\engine\build-dsdneo.ps1 `
        -Src $Src -Build $Build -Log (Join-Path $PSScriptRoot 'engine-build.log')
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    powershell -NoProfile -ExecutionPolicy Bypass -File spikes\rtl\link-web.ps1 -Build $Build -Out $Out
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    node spikes/node_modules/esbuild/bin/esbuild spikes/rtl/probe-worker.mjs spikes/rtl/radio-worker.mjs `
        --bundle --format=esm --keep-names --target=chrome120 --outdir=spikes/rtl/dist
    exit $LASTEXITCODE
} finally {
    Stop-Transcript | Out-Null
}
