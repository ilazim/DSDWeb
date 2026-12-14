# Builds mbelib-neo as a WebAssembly static library into build\wasm\mbelib.
$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
. (Join-Path $Root 'tools\env.ps1')

$Src = Join-Path $Root 'third_party\mbelib-neo'
$Build = Join-Path $Root 'build\wasm\mbelib'
$Prefix = Join-Path $Root 'build\wasm\prefix'

$ErrorActionPreference = 'Continue'
emcmake cmake -S $Src -B $Build -G Ninja `
    -DCMAKE_BUILD_TYPE=Release `
    "-DCMAKE_INSTALL_PREFIX=$Prefix" `
    -DMBELIB_BUILD_TESTS=OFF -DMBELIB_BUILD_EXAMPLES=OFF `
    -DMBELIB_ENABLE_NATIVE=OFF -DMBELIB_ENABLE_HARDENING=OFF `
    -DMBELIB_ENABLE_SIMD=ON `
    "-DCMAKE_C_FLAGS=-msimd128 -pthread" 2>&1 | ForEach-Object { "$_" }
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
cmake --build $Build 2>&1 | ForEach-Object { "$_" }
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
cmake --install $Build 2>&1 | ForEach-Object { "$_" }
exit $LASTEXITCODE
