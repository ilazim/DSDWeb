param([string]$Caps = '3,1', [string]$Runtime = 'chrome')
$ErrorActionPreference = 'Continue'
. tools\env.ps1
node spikes/perf/measure.mjs --tag caps --runtime $Runtime --pacing realtime --mode tetra --cap $Caps 2>&1 | ForEach-Object { "$_" }
exit $LASTEXITCODE
