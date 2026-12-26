# SPDX-License-Identifier: GPL-3.0-or-later
param(
    [string]$Package = $env:DSDWEB_HEADLESS_BASE_PACKAGE,
    [string]$Node = $(if ($env:DSDWEB_HEADLESS_NODE) { $env:DSDWEB_HEADLESS_NODE } else { 'node.exe' }),
    [string]$Go = $(if ($env:DSDWEB_HEADLESS_GO) { $env:DSDWEB_HEADLESS_GO } else { 'go.exe' }),
    [string]$CertificateDistro = 'RadioFoundry-Build',
    [string]$Report = $env:DSDWEB_HEADLESS_DUAL_REPORT
)

Set-Location (Join-Path $PSScriptRoot '..\..')
. tools\env.ps1
$ErrorActionPreference='Stop'
if (!$Package) { throw 'Supply an extracted Windows x64 receiver package with -Package.' }
$node=(Get-Command $Node -ErrorAction Stop).Source
$go=(Get-Command $Go -ErrorAction Stop).Source
$cache=Join-Path $env:LOCALAPPDATA 'Temp\opencode'
$scratch=Join-Path $cache ('dsdweb-headless-dual-package-' + [Guid]::NewGuid().ToString('N'))
$base=(Resolve-Path -LiteralPath $Package).Path
$package=Join-Path $scratch 'package'
if (Get-NetTCPConnection -State Listen -LocalPort 18942,18943,18944,18945 -ErrorAction SilentlyContinue) { throw 'A dual-route fixture port is occupied.' }
New-Item -ItemType Directory -Path $scratch | Out-Null
$guest=$null
try {
    Copy-Item -LiteralPath $base -Destination $package -Recurse
    Copy-Item -LiteralPath server/lan/receiver-host.mjs,server/lan/host.html -Destination $package -Force
    $env:DSDWEB_HEADLESS_DUAL_PACKAGE=$package
    $env:DSDWEB_TEST_TMP=$cache
    $env:DSDWEB_LAN_NUMERIC_ICE=$null
    $env:DSDWEB_E2E=$null
    $env:VITE_DSDWEB_ACCOUNTS='off'
    $env:VITE_DSDWEB_INTERNET='on'
    $env:VITE_DSDWEB_UNIFIED_INVITES='on'
    $env:VITE_DSDWEB_RELAY='off'
    $env:VITE_DSDWEB_PUBLIC_APP_URL='https://127.0.0.1:18942/'
    $env:VITE_SUPABASE_URL='https://127.0.0.1:18945'
    $env:VITE_SUPABASE_ANON_KEY='sb_publishable_headless_local_test'
    $env:DSDWEB_PUBLIC_INDEXING=$null
    Remove-Item Env:DEBUG,Env:DEBUG_FILE,Env:PWDEBUG,Env:NODE_DEBUG,Env:SSLKEYLOGFILE -ErrorAction SilentlyContinue
    Push-Location apps/web
    try {
        & $node node_modules/vite/bin/vite.js build --outDir "$package\web" --emptyOutDir
        if ($LASTEXITCODE) { exit $LASTEXITCODE }
    } finally { Pop-Location }
    @'
const esbuild = require('./node_modules/.pnpm/esbuild@0.27.7/node_modules/esbuild/lib/main.js');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const out = process.env.DSDWEB_HEADLESS_DUAL_PACKAGE;
esbuild.buildSync({ entryPoints: ['server/lan/host-page.ts'], bundle: true, format: 'iife', outfile: out + '/host-page.js' });
esbuild.buildSync({ entryPoints: ['server/lan/host-runner.ts'], bundle: true, platform: 'node', format: 'esm',
  external: ['@playwright/test'], outfile: out + '/host-runner.mjs' });
esbuild.build({ entryPoints: ['tests/e2e/remote-headless-dual.ts'], bundle: true, platform: 'node', format: 'esm',
  external: ['@playwright/test'], outfile: out + '/remote-headless-dual.mjs', plugins: [{ name: 'keep-test-database-assets', setup(build) {
    // Node loads this TypeScript module beside its migrations and PGlite assets.
    build.onResolve({ filter: /\/test\/remote-database$/ }, ({ path, resolveDir }) => ({
      path: pathToFileURL(resolve(resolveDir, `${path}.ts`)).href, external: true,
    }));
  } }] }).catch(() => { process.exitCode = 1; });
'@ | & $node
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $env:GOTOOLCHAIN='local'
    $env:GOPROXY='off'
    $env:GOSUMDB='off'
    $env:CGO_ENABLED='0'
    $env:GOOS='windows'
    $env:GOARCH='amd64'
    Push-Location bridge
    try { & $go build -trimpath -o "$package\bin\dsdweb-bridge.exe" .; if ($LASTEXITCODE) { exit $LASTEXITCODE } }
    finally { Pop-Location }
    $linux=wsl.exe -d $CertificateDistro --exec wslpath -a $package
    if ($LASTEXITCODE) { throw 'Cannot resolve the fixture directory in WSL.' }
    $ErrorActionPreference='Continue'
    wsl.exe -d $CertificateDistro --exec openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj '/CN=receiver.test' -addext 'subjectAltName=IP:127.0.0.1,DNS:receiver.test' -keyout "$linux/key.pem" -out "$linux/cert.pem" 2>$null
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $guest=Start-Process -FilePath "$package\bin\dsdweb-bridge.exe" -ArgumentList ('-lan-listen 127.0.0.1:18942 -lan-cert "{0}\cert.pem" -lan-key "{0}\key.pem" -lan-app "{0}\web" -origin https://127.0.0.1:18942' -f $package) `
        -PassThru -WindowStyle Hidden -RedirectStandardOutput "$scratch\guest.out" -RedirectStandardError "$scratch\guest.err"
    $until=[DateTime]::UtcNow.AddSeconds(8)
    while (!(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort 18942 -ErrorAction SilentlyContinue)) {
        if ($guest.HasExited -or [DateTime]::UtcNow -ge $until) { throw 'Local guest app bridge did not start.' }
        Start-Sleep -Milliseconds 100
    }
    if ($Report) {
        & $node --test "$package\remote-headless-dual.mjs" 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $Report
    } else {
        & $node --test "$package\remote-headless-dual.mjs" 2>&1 | ForEach-Object { "$_" }
    }
    exit $LASTEXITCODE
} finally {
    if ($guest -and !$guest.HasExited) { $guest.Kill(); $null=$guest.WaitForExit(5000) }
    if ($guest) { $guest.Dispose() }
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
