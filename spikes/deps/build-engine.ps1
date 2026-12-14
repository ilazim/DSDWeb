# Run from the project root. PowerShell's call operator binds the CMake argument array.
powershell -NoProfile -ExecutionPolicy Bypass -File spikes\deps\build-codec2.ps1
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& spikes\engine\build-dsdneo.ps1 -Src third_party\dsd-neo-wt\deps -Build build\wasm\deps-dsdneo `
    -Log build\deps-dsdneo-build.log -ExtraPrefix build\wasm\prefix-deps `
    -ExtraCMakeArgs @('-DCMAKE_DISABLE_FIND_PACKAGE_CODEC2=OFF')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
powershell -NoProfile -ExecutionPolicy Bypass -File spikes\engine\link-web.ps1 `
    -Build build\wasm\deps-dsdneo -Out (Join-Path $PWD 'build\wasm\deps-web')
exit $LASTEXITCODE
