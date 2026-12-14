$ErrorActionPreference = 'Continue'
. tools\env.ps1
node spikes/perf/measure.mjs --tag paced --runtime chrome,edge --pacing realtime --mode tetra 2>&1 | ForEach-Object { "$_" }
exit $LASTEXITCODE
