$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
. (Join-Path $Root 'tools\env.ps1')
$Usb = Join-Path $Root 'build\wasm\rtl-libusb-src\libusb'
$Rtl = Join-Path $Root 'third_party\dsd-neo-wt\rtl\android\third_party\librtlsdr'
$Out = Join-Path $Root 'build\wasm\rtl-a'
$Prefix = Join-Path $Root 'build\wasm\prefix-rtl'
New-Item -ItemType Directory -Force -Path $Out, "$Prefix\lib", "$Prefix\include\libusb-1.0" | Out-Null
Copy-Item "$Usb\libusb.h" "$Prefix\include\libusb-1.0"
Copy-Item "$Rtl\include\rtl-sdr*.h" "$Prefix\include"
Start-Transcript -Path (Join-Path $PSScriptRoot 'build-a.log') -Force | Out-Null

function Run([string]$Exe, [string[]]$Arguments) {
    $ErrorActionPreference = 'Continue'
    & $Exe @Arguments 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw "$Exe failed ($LASTEXITCODE): $Arguments" }
}

try {
    $Config = Join-Path $Out 'config.h'
    Copy-Item (Join-Path $PSScriptRoot 'libusb-config.h') $Config -Force
    $UsbObjects = foreach ($file in @('core.c','descriptor.c','hotplug.c','io.c','strerror.c','sync.c','os/events_posix.c','os/threads_posix.c','os/emscripten_webusb.cpp')) {
        $Object = Join-Path $Out ((Split-Path $file -Leaf) + '.o')
        $Compiler = 'emcc'
        $Flags = @()
        if ($file.EndsWith('.cpp')) { $Compiler = 'em++'; $Flags = @('-std=c++20') }
        Run $Compiler (@('-O3', '-matomics', '-I', $Usb, '-I', $Out, '-c', (Join-Path $Usb $file), '-o', $Object) + $Flags) | Out-Host
        $Object
    }
    $UsbLib = Join-Path $Prefix 'lib\libusb-1.0.a'
    Run emar (@('rcs', $UsbLib) + $UsbObjects)
    $RtlObjects = foreach ($file in Get-ChildItem "$Rtl\src\*.c") {
        $Object = Join-Path $Out ($file.Name + '.o')
        Run emcc @('-O3', '-I', "$Rtl\include", '-I', $Usb, '-c', $file.FullName, '-o', $Object) | Out-Host
        $Object
    }
    $RtlLib = Join-Path $Prefix 'lib\librtlsdr.a'
    Run emar (@('rcs', $RtlLib) + $RtlObjects)
    foreach ($mode in @('JSPI', 'ASYNCIFY')) {
        $ModeFlags = "-s$mode=1"
        $ExportFlags = @()
        if ($mode -eq 'JSPI') { $ExportFlags = @('-sJSPI_EXPORTS=run_counter_test') }
        Run em++ (@('-O3', '--bind', '--no-entry', $ModeFlags, '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sENVIRONMENT=web,worker',
            '-sEXPORTED_RUNTIME_METHODS=ccall', '-I', "$Rtl\include", (Join-Path $PSScriptRoot 'a-probe.c'), $RtlLib, $UsbLib,
            '-o', (Join-Path $Out ($mode.ToLowerInvariant() + '.mjs'))) + $ExportFlags)
    }
    Get-ChildItem $Out -Include *.wasm,*.mjs -File -Recurse | Select-Object Name,Length | Format-Table | Out-Host
} finally {
    Stop-Transcript | Out-Null
}
