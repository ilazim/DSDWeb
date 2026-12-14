# Links the already-compiled dsd-neo (build-dsdneo.ps1) a second time as a browser ES module
# into build\wasm\web\dsd-neo.mjs. Same objects and libraries as the Node build, browser link flags.
param([string]$Build, [string]$Out)
$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
. (Join-Path $Root 'tools\env.ps1')

if (-not $Build) { $Build = Join-Path $Root 'build\wasm\dsdneo' }
if (-not $Out) { $Out = Join-Path $Root 'build\wasm\web' }
New-Item -ItemType Directory -Force -Path $Out | Out-Null

# Take the object files and libraries of the dsd-neo.js link from the Ninja build file.
$lines = Get-Content (Join-Path $Build 'build.ninja')
$start = [Array]::FindIndex($lines, [Predicate[string]] { param($l) $l.StartsWith('build apps/dsd-cli/dsd-neo.js:') })
if ($start -lt 0) { throw 'dsd-neo.js link rule not found in build.ninja; run build-dsdneo.ps1 first' }
$objects = @('apps/dsd-cli/CMakeFiles/dsd-neo.dir/main.c.o', 'apps/dsd-cli/CMakeFiles/dsd-neo.dir/frontend.c.o')
$libsLine = ''
for ($i = $start + 1; $i -lt $lines.Count -and $lines[$i] -match '^\s'; $i++) {
    if ($lines[$i] -match '^\s+LINK_LIBRARIES = (.*)$') { $libsLine = $Matches[1] }
}
$libs = $libsLine.Trim() -split '\s+' | Where-Object { $_ }

$flags = @(
    '-O3', '-pthread', '-fexceptions',
    '-sPTHREAD_POOL_SIZE=8', '-sINITIAL_MEMORY=256MB', '-sALLOW_MEMORY_GROWTH=1', '-sMAXIMUM_MEMORY=2GB',
    '-sSTACK_SIZE=4MB', '-sDEFAULT_PTHREAD_STACK_SIZE=2MB',
    '-sENVIRONMENT=web,worker', '-sPROXY_TO_PTHREAD=1', '-sEXIT_RUNTIME=1',
    '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sEXPORT_NAME=createDsdNeo', '-sINVOKE_RUN=0',
    '-sEXPORTED_RUNTIME_METHODS=callMain,FS', '-sFORCE_FILESYSTEM=1'
)

Push-Location $Build
try {
    $ErrorActionPreference = 'Continue'
    & em++ @flags @objects @libs -o (Join-Path $Out 'dsd-neo.mjs') 2>&1 | ForEach-Object { "$_" }
    $rc = $LASTEXITCODE
} finally {
    Pop-Location
}
Get-ChildItem $Out | Select-Object Name, Length | Format-Table -AutoSize | Out-String | Write-Host
exit $rc
