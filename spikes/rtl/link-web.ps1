param([string]$Build, [string]$Out)
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
. (Join-Path $Root 'tools\env.ps1')
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$lines = Get-Content (Join-Path $Build 'build.ninja')
$start = [Array]::FindIndex($lines, [Predicate[string]] { param($line) $line.StartsWith('build apps/dsd-cli/dsd-neo.js:') })
if ($start -lt 0) { throw 'dsd-neo.js link rule not found in build.ninja' }
$libs = @()
for ($i = $start + 1; $i -lt $lines.Count -and $lines[$i] -match '^\s'; $i++) {
    if ($lines[$i] -match '^\s+LINK_LIBRARIES = (.*)$') { $libs = $Matches[1].Trim() -split '\s+' }
}
if (!$libs) { throw 'No dsd-neo link libraries found' }
$objects = @('apps/dsd-cli/CMakeFiles/dsd-neo.dir/main.c.o', 'apps/dsd-cli/CMakeFiles/dsd-neo.dir/frontend.c.o')
$flags = @(
    '-O3', '-pthread', '-fexceptions',
    '-sPTHREAD_POOL_SIZE=8', '-sINITIAL_MEMORY=256MB', '-sALLOW_MEMORY_GROWTH=1', '-sMAXIMUM_MEMORY=2GB',
    '-sSTACK_SIZE=4MB', '-sDEFAULT_PTHREAD_STACK_SIZE=2MB',
    '-sENVIRONMENT=web,worker', '-sPROXY_TO_PTHREAD=1', '-sEXIT_RUNTIME=1',
    '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sEXPORT_NAME=createDsdNeo', '-sINVOKE_RUN=0',
    '-sEXPORTED_RUNTIME_METHODS=callMain,FS,HEAPU8', '-sFORCE_FILESYSTEM=1'
)
Push-Location $Build
try {
    $ErrorActionPreference = 'Continue'
    & em++ @flags @objects @libs -o (Join-Path $Out 'dsd-neo.mjs') 2>&1 | ForEach-Object { "$_" }
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
