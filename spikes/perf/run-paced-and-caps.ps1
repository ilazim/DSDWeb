$ErrorActionPreference = 'Continue'
. tools\env.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File spikes/perf/run-paced.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File spikes/perf/run-caps.ps1
exit $LASTEXITCODE
