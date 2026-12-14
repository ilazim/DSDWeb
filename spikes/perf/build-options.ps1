param([ValidateSet('o2','lto','no-simd','fixed','growable','small','baseline')][string]$Variant)
$ErrorActionPreference = 'Stop'
. tools\env.ps1
if (-not $env:OPENCHAMBER_HEAVY_RUN_TICKET) { throw 'Claim a heavy-run slot first' }
$root = (Get-Location).Path
$out = Join-Path $root "build\wasm\perf-web-$Variant"
$build = Join-Path $root "build\wasm\perf-dsdneo-$Variant"
New-Item -ItemType Directory -Force -Path $out | Out-Null
Start-Transcript -Path "$out\build.log" -Force | Out-Null
try {
    if ($Variant -in 'o2','lto','no-simd') {
        $opt = '-O3'
        $simd = '-msimd128'
        $lto = ''
        if ($Variant -eq 'o2') { $opt = '-O2' }
        if ($Variant -eq 'lto') { $lto = '-flto' }
        if ($Variant -eq 'no-simd') { $simd = '' }
        $src = Join-Path $root 'third_party\dsd-neo-wt\perf'
        $prefix = (Join-Path $root 'build\wasm\prefix') -replace '\\','/'
        $flags = "-pthread -fexceptions $simd $lto"
        $ErrorActionPreference = 'Continue'
        if (-not (Test-Path "$build\build.ninja")) {
            $cmake = @('-S',$src,'-B',$build,'-G','Ninja','-DCMAKE_BUILD_TYPE=Release',
                "-DCMAKE_PREFIX_PATH=$prefix", "-DCMAKE_FIND_ROOT_PATH=$prefix",
                "-Dmbe-neo_DIR=$prefix/lib/cmake/mbe-neo", "-DSndFile_DIR=$prefix/lib/cmake/SndFile",
                '-DBUILD_TESTING=OFF','-DDSD_ENABLE_TERMINAL_UI=OFF','-DDSD_ENABLE_QT_UI=OFF','-DDSD_ENABLE_API=OFF',
                '-DDSD_ENABLE_RTLSDR=OFF','-DDSD_ENABLE_SOAPYSDR=OFF','-DDSD_ENABLE_AIRSPY=OFF',
                '-DDSD_FORCE_RADIO_PIPELINE=ON','-DDSD_AUDIO_BACKEND=none','-DCMAKE_DISABLE_FIND_PACKAGE_CODEC2=ON',
                '-DCMAKE_DISABLE_FIND_PACKAGE_CURL=ON','-DCMAKE_DISABLE_FIND_PACKAGE_EXPAT=ON',
                '-DCMAKE_DISABLE_FIND_PACKAGE_Libusb=ON','-DDSD_ENABLE_NATIVE=OFF','-DDSD_ENABLE_HARDENING=OFF',
                '-DDSD_WARNINGS_AS_ERRORS=OFF',"-DCMAKE_C_FLAGS=$flags","-DCMAKE_CXX_FLAGS=$flags",
                "-DCMAKE_C_FLAGS_RELEASE=$opt -DNDEBUG","-DCMAKE_CXX_FLAGS_RELEASE=$opt -DNDEBUG")
            emcmake cmake @cmake 2>&1 | ForEach-Object { "$_" }
            if ($LASTEXITCODE) { throw "configure failed: $LASTEXITCODE" }
        }
        # Build a response file for the browser link from Ninja's dependency graph;
        # the Node CLI link is not used in these compile-option tests.
    } else {
        $build = Join-Path $root 'build\wasm\dsdneo'
    }
    $lines = Get-Content "$build\build.ninja"
    $start = [Array]::FindIndex($lines, [Predicate[string]] { param($l) $l.StartsWith('build apps/dsd-cli/dsd-neo.js:') })
    if ($start -lt 0) { throw 'No dsd-neo.js build rule' }
    $objects = @('apps/dsd-cli/CMakeFiles/dsd-neo.dir/main.c.o','apps/dsd-cli/CMakeFiles/dsd-neo.dir/frontend.c.o')
    for ($i = $start + 1; $i -lt $lines.Count -and $lines[$i] -match '^\s'; $i++) {
        if ($lines[$i] -match '^\s+LINK_LIBRARIES = (.*)$') { $libs = $Matches[1].Trim() -split '\s+' }
    }
    $linkFlags = @('-O3','-pthread','-fexceptions','-sSTACK_SIZE=4MB','-sDEFAULT_PTHREAD_STACK_SIZE=2MB',
        '-sENVIRONMENT=web,worker','-sPROXY_TO_PTHREAD=1','-sEXIT_RUNTIME=1','-sMODULARIZE=1','-sEXPORT_ES6=1',
        '-sEXPORT_NAME=createDsdNeo','-sINVOKE_RUN=0','-sEXPORTED_RUNTIME_METHODS=callMain,FS,HEAPU8','-sFORCE_FILESYSTEM=1')
    $pool = 8
    $memory = '256MB'
    if ($Variant -eq 'small') { $pool = 3; $memory = '64MB' }
    $linkFlags += "-sPTHREAD_POOL_SIZE=$pool","-sINITIAL_MEMORY=$memory"
    if ($Variant -ne 'fixed') { $linkFlags += '-sALLOW_MEMORY_GROWTH=1','-sMAXIMUM_MEMORY=2GB' }
    if ($Variant -eq 'growable') { $linkFlags += '-sGROWABLE_ARRAYBUFFERS=2' }
    if ($Variant -eq 'lto') { $linkFlags += '-flto' }
    if ($Variant -in 'o2','lto','no-simd') {
        $targets = @($objects + ($libs | Where-Object { $_ -like '*.a' -and $_ -notmatch '^([A-Za-z]:|/)' }))
        ninja -C $build -k 0 -j 8 @targets 2>&1 | ForEach-Object { "$_" }
        if ($LASTEXITCODE) {
            ninja -C $build -k 0 -j 8 @targets 2>&1 | ForEach-Object { "$_" }
            if ($LASTEXITCODE) { throw "compile failed: $LASTEXITCODE" }
        }
    }
    Push-Location $build
    try {
        $ErrorActionPreference = 'Continue'
        em++ @linkFlags @objects @libs -o "$out\dsd-neo.mjs" 2>&1 | ForEach-Object { "$_" }
        if ($LASTEXITCODE) { throw "browser link failed: $LASTEXITCODE" }
    } finally { Pop-Location }
    Get-Item "$out\dsd-neo.wasm" | Select-Object Name,Length | Out-Host
} finally { Stop-Transcript | Out-Null }
