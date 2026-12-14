# SPDX-License-Identifier: GPL-3.0-or-later
# Installs the portable build toolchain into .tools\ (no admin rights needed).
# Run again to repair; finished parts are skipped.
#   powershell -ExecutionPolicy Bypass -File tools\setup-toolchain.ps1
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root = Split-Path -Parent $PSScriptRoot
$Tools = Join-Path $Root '.tools'
$Cache = Join-Path $Tools '_downloads'
New-Item -ItemType Directory -Force -Path $Tools, $Cache | Out-Null

$EmsdkVersion = (Get-Content (Join-Path $PSScriptRoot 'emsdk-version') -Raw).Trim()

$Packages = @(
    @{ Name = 'git';   Check = 'cmd\git.exe';
       Url = 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip' },
    @{ Name = 'cmake'; Check = 'bin\cmake.exe'; Strip = $true;
       Url = 'https://github.com/Kitware/CMake/releases/download/v4.5.1/cmake-4.5.1-windows-x86_64.zip' },
    @{ Name = 'ninja'; Check = 'ninja.exe';
       Url = 'https://github.com/ninja-build/ninja/releases/download/v1.13.2/ninja-win.zip' },
    @{ Name = 'node';  Check = 'node.exe'; Strip = $true;
       Url = 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip' },
    @{ Name = 'emsdk'; Check = 'emsdk.bat'; Strip = $true;
       Url = "https://github.com/emscripten-core/emsdk/archive/refs/tags/$EmsdkVersion.zip" }
)

foreach ($p in $Packages) {
    $dest = Join-Path $Tools $p.Name
    if (Test-Path (Join-Path $dest $p.Check)) { Write-Host "ok      $($p.Name)"; continue }
    $zip = Join-Path $Cache ([IO.Path]::GetFileName($p.Url))
    if (-not (Test-Path $zip)) {
        Write-Host "fetch   $($p.Name)  $($p.Url)"
        Invoke-WebRequest -Uri $p.Url -OutFile "$zip.part" -UseBasicParsing
        Move-Item "$zip.part" $zip -Force
    }
    Write-Host "unpack  $($p.Name)"
    if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
    if ($p.Strip) {
        $tmp = "$dest.tmp"
        if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
        Expand-Archive -Path $zip -DestinationPath $tmp
        $inner = Get-ChildItem $tmp | Select-Object -First 1
        Move-Item $inner.FullName $dest
        Remove-Item -Recurse -Force $tmp
    } else {
        Expand-Archive -Path $zip -DestinationPath $dest
    }
}

$emsdk = Join-Path $Tools 'emsdk'
$emcc = Join-Path $emsdk 'upstream\emscripten\emcc.exe'
if (-not (Test-Path $emcc)) {
    Write-Host "emsdk   install $EmsdkVersion"
    $env:PATH = "$(Join-Path $Tools 'git\cmd');$env:PATH"
    # emsdk prints progress on stderr; Windows PowerShell would report it as an error.
    $ErrorActionPreference = 'Continue'
    & (Join-Path $emsdk 'emsdk.bat') install $EmsdkVersion 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw "emsdk install failed" }
    & (Join-Path $emsdk 'emsdk.bat') activate $EmsdkVersion 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw "emsdk activate failed" }
    $ErrorActionPreference = 'Stop'
} else {
    Write-Host "ok      emscripten $EmsdkVersion"
}
Write-Host "done. Load the environment with: . tools\env.ps1"
exit 0
