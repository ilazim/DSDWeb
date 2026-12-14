# Builds libsndfile (WAV/PCM only, no external codecs) as a WebAssembly static library.
$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
. (Join-Path $Root 'tools\env.ps1')

$Src = Join-Path $Root 'third_party\libsndfile'
$Build = Join-Path $Root 'build\wasm\sndfile'
$Prefix = Join-Path $Root 'build\wasm\prefix'

$ErrorActionPreference = 'Continue'
emcmake cmake -S $Src -B $Build -G Ninja `
    -DCMAKE_BUILD_TYPE=Release `
    "-DCMAKE_INSTALL_PREFIX=$Prefix" `
    -DBUILD_SHARED_LIBS=OFF -DBUILD_PROGRAMS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_TESTING=OFF `
    -DENABLE_EXTERNAL_LIBS=OFF -DENABLE_MPEG=OFF -DENABLE_CPACK=OFF -DENABLE_PACKAGE_CONFIG=ON `
    -DINSTALL_MANPAGES=OFF -DBUILD_REGTEST=OFF `
    '-DCMAKE_POLICY_VERSION_MINIMUM=3.5' `
    "-DCMAKE_C_FLAGS=-pthread" 2>&1 | ForEach-Object { "$_" }
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
cmake --build $Build 2>&1 | ForEach-Object { "$_" }
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
cmake --install $Build 2>&1 | ForEach-Object { "$_" }
exit $LASTEXITCODE
