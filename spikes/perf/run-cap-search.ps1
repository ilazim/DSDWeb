$ErrorActionPreference = 'Continue'
. tools\env.ps1
node spikes/perf/measure.mjs --tag caps --runtime chrome --pacing realtime --mode tetra --rate 2400000 --cap 0.75,0.5 2>&1 | ForEach-Object { "$_" }
node spikes/perf/measure.mjs --tag option-baseline --runtime chrome --mode tetra --rate 2400000 --web /build/wasm/perf-web-baseline/dsd-neo.mjs 2>&1 | ForEach-Object { "$_" }
