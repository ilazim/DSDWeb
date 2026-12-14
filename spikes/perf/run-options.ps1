$ErrorActionPreference = 'Continue'
. tools\env.ps1
foreach ($variant in 'baseline','fixed','growable','small','o2','lto','no-simd') {
    powershell -NoProfile -ExecutionPolicy Bypass -File spikes/perf/build-options.ps1 $variant 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE) { Write-Warning "Skipped benchmark for failed build: $variant"; continue }
    node spikes/perf/measure.mjs --tag "option-$variant" --runtime chrome --mode tetra --rate 2400000 --web "/build/wasm/perf-web-$variant/dsd-neo.mjs" 2>&1 | ForEach-Object { "$_" }
}
