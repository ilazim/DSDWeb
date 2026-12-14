# Run from the project root while spikes/server.mjs is listening on port 8788.
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
. (Join-Path $Root 'tools\env.ps1')
$Native = 'spikes\engine\downloads\dsd-neo-win\bin\dsd-neo.exe'
$Wasm = 'build\wasm\deps-dsdneo\apps\dsd-cli\dsd-neo.js'
$Log = 'spikes\deps\results\verify.log'
New-Item -ItemType Directory -Force (Split-Path $Log) | Out-Null
$ErrorActionPreference = 'Continue'
node spikes\deps\make-wavs.mjs $Native 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $Log
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node spikes\deps\run-fixtures.mjs $Wasm 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $Log -Append
$IqStatus = $LASTEXITCODE
node spikes\deps\run-browser.mjs 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $Log -Append
$BrowserStatus = $LASTEXITCODE
node spikes\deps\compare-native.mjs $Native $Wasm spikes\deps\results\browser.json 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $Log -Append
if ($IqStatus -or $BrowserStatus -or $LASTEXITCODE) { exit 1 }
