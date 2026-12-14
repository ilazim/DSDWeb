$ErrorActionPreference = 'Stop'
$failed = 0
foreach ($approach in 'b', 'a') {
    powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "build-$approach.ps1")
    if ($LASTEXITCODE -ne 0) { $failed = $LASTEXITCODE }
}
exit $failed
