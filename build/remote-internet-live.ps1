# SPDX-License-Identifier: GPL-3.0-or-later
# Runs only tests/e2e/remote-internet.live.spec.ts against a separate Supabase test project.
# Set SUPABASE_TEST_URL and SUPABASE_TEST_KEY (the browser publishable key) in the environment.
# Run it inside a heavy-job slot (see AGENTS.md). The spec deletes its server row at the end, even on failure.
Set-ExecutionPolicy -Scope Process Bypass -Force
. (Join-Path $PSScriptRoot '..\tools\env.ps1')
Set-Location (Join-Path $PSScriptRoot '..')
$ErrorActionPreference = 'Continue'

$missing = @('SUPABASE_TEST_URL', 'SUPABASE_TEST_KEY') |
    Where-Object { -not (Get-Item "env:$_" -ErrorAction SilentlyContinue).Value }
if ($missing) { Write-Error ("Missing: " + ($missing -join ', ')); exit 2 }

$sharedUrl = (Get-Content 'apps\web\.env.production' -ErrorAction Stop |
    Where-Object { $_ -like 'VITE_SUPABASE_URL=*' }) -replace '^VITE_SUPABASE_URL=', ''
if (([uri]$env:SUPABASE_TEST_URL).Host -eq ([uri]$sharedUrl).Host) {
    Write-Error 'Use a separate Supabase test project.'
    exit 2
}

$env:DSDWEB_TEST_HOSTED = '1'
if (-not $env:DSDWEB_TEST_PORT) { $env:DSDWEB_TEST_PORT = '8797' }
corepack pnpm exec playwright test tests/e2e/remote-internet.live.spec.ts --project=chromium --workers=1 --trace=off --reporter=list 2>&1 | ForEach-Object { "$_" }
exit $LASTEXITCODE
