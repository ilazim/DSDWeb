# Builds the Codec2 1.2.0 archive and installs its library and headers.
$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
. (Join-Path $Root 'tools\env.ps1')
$Source = Join-Path $Root 'third_party\codec2'
$Staged = Join-Path $Root 'build\wasm\deps-codec2-src'
$Build = Join-Path $Root 'build\wasm\deps-codec2'
$Prefix = Join-Path $Root 'build\wasm\prefix-deps'
Start-Transcript -Path (Join-Path $Root 'build\deps-codec2-build.log') -Force | Out-Null
try {
    New-Item -ItemType Directory -Force $Staged, $Build | Out-Null
    Get-ChildItem -LiteralPath $Source | Copy-Item -Destination $Staged -Recurse -Force
    $Generator = Join-Path $Build 'generate_codebook.js'
    $ErrorActionPreference = 'Continue'
    emcc (Join-Path $Staged 'src\generate_codebook.c') -O2 -sNODERAWFS=1 -sENVIRONMENT=node -o $Generator 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    # Upstream cross-compilation tries to build a native generator and assumes a suffixless
    # executable. Run the same generator with Node instead, in an isolated copy of the source.
    $CmakePath = Join-Path $Staged 'src\CMakeLists.txt'
    $Cmake = [IO.File]::ReadAllText($CmakePath)
    $Cmake = $Cmake -replace '(?s)if\(CMAKE_CROSSCOMPILING\).*?else\(CMAKE_CROSSCOMPILING\)', @'
if(CMAKE_CROSSCOMPILING)
    set(codebook_command "${CODEC2_NODE}" "${CODEC2_GENERATOR}")
    set(codebook_dependency "${CODEC2_GENERATOR}")
else(CMAKE_CROSSCOMPILING)
'@
    $Cmake = $Cmake.Replace('COMMAND generate_codebook ', 'COMMAND ${codebook_command} ')
    $Cmake = $Cmake.Replace('DEPENDS generate_codebook ', 'DEPENDS ${codebook_dependency} ')
    [IO.File]::WriteAllText($CmakePath, $Cmake)

    $Node = (Get-Command node).Source
    emcmake cmake -S $Staged -B $Build -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF `
        "-DCMAKE_INSTALL_PREFIX=$Prefix" "-DCODEC2_NODE=$Node" "-DCODEC2_GENERATOR=$Generator" `
        '-DCMAKE_C_FLAGS=-pthread -msimd128' 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    cmake --build $Build --target codec2 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    cmake --install $Build 2>&1 | ForEach-Object { "$_" }
    exit $LASTEXITCODE
} finally {
    Stop-Transcript | Out-Null
}
