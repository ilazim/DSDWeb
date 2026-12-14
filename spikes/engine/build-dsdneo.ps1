# Builds the dsd-neo command-line program for WebAssembly (Node.js target) into build\wasm\dsdneo.
# Needs build-mbelib.ps1 and build-sndfile.ps1 first.
# -Src, -Build, -Log and -ExtraPrefix let parallel work use its own dsd-neo worktree, build folder and extra
# dependency prefix; -ExtraCMakeArgs is appended to the configure command.
param(
    [switch]$Reconfigure,
    [string]$Src,
    [string]$Build,
    [string]$Log,
    [string[]]$ExtraPrefix = @(),
    [string[]]$ExtraCMakeArgs = @()
)
$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
. (Join-Path $Root 'tools\env.ps1')
if (-not $Log) { $Log = Join-Path $Root 'build\dsdneo-build.log' }
Start-Transcript -Path $Log -Force | Out-Null

if (-not $Src) { $Src = Join-Path $Root 'third_party\dsd-neo' }
if (-not $Build) { $Build = Join-Path $Root 'build\wasm\dsdneo' }
$BasePrefix = (Join-Path $Root 'build\wasm\prefix') -replace '\\', '/'
$Prefix = (@($ExtraPrefix | ForEach-Object { (Resolve-Path $_).Path -replace '\\', '/' }) + @($BasePrefix)) -join ';'

# Engine threads, a 512 MiB starting heap that may grow, Node file access for the
# fixtures, and the decoder's exit code passed through.
$LinkFlags = @(
    '-pthread', '-sPTHREAD_POOL_SIZE=12', '-sINITIAL_MEMORY=512MB', '-sALLOW_MEMORY_GROWTH=1',
    '-sMAXIMUM_MEMORY=2GB', '-sSTACK_SIZE=4MB', '-sDEFAULT_PTHREAD_STACK_SIZE=2MB',
    '-sNODERAWFS=1', '-sEXIT_RUNTIME=1', '-sENVIRONMENT=node,worker', '-sPROXY_TO_PTHREAD=1',
    '-fexceptions'
) -join ' '

if ($Reconfigure -or -not (Test-Path (Join-Path $Build 'build.ninja'))) {
    $ErrorActionPreference = 'Continue'
    emcmake cmake -S $Src -B $Build -G Ninja `
        -DCMAKE_BUILD_TYPE=Release `
        "-DCMAKE_PREFIX_PATH=$Prefix" "-DCMAKE_FIND_ROOT_PATH=$Prefix" `
        "-Dmbe-neo_DIR=$BasePrefix/lib/cmake/mbe-neo" "-DSndFile_DIR=$BasePrefix/lib/cmake/SndFile" `
        -DBUILD_TESTING=OFF `
        -DDSD_ENABLE_TERMINAL_UI=OFF -DDSD_ENABLE_QT_UI=OFF -DDSD_ENABLE_API=OFF `
        -DDSD_ENABLE_RTLSDR=OFF -DDSD_ENABLE_SOAPYSDR=OFF -DDSD_ENABLE_AIRSPY=OFF `
        -DDSD_FORCE_RADIO_PIPELINE=ON -DDSD_AUDIO_BACKEND=none `
        -DCMAKE_DISABLE_FIND_PACKAGE_CODEC2=ON -DCMAKE_DISABLE_FIND_PACKAGE_CURL=ON `
        -DCMAKE_DISABLE_FIND_PACKAGE_EXPAT=ON -DCMAKE_DISABLE_FIND_PACKAGE_Libusb=ON `
        -DDSD_ENABLE_NATIVE=OFF -DDSD_ENABLE_HARDENING=OFF -DDSD_WARNINGS_AS_ERRORS=OFF `
        "-DCMAKE_C_FLAGS=-pthread -msimd128 -fexceptions" `
        "-DCMAKE_CXX_FLAGS=-pthread -msimd128 -fexceptions" `
        "-DCMAKE_EXE_LINKER_FLAGS=$LinkFlags" @ExtraCMakeArgs 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { $rc = $LASTEXITCODE; Stop-Transcript | Out-Null; exit $rc }
    $ErrorActionPreference = 'Stop'
}
$ErrorActionPreference = 'Continue'
cmake --build $Build --target dsd-neo -- -k 0 2>&1 | ForEach-Object { "$_" }
$rc = $LASTEXITCODE
Stop-Transcript | Out-Null
exit $rc
