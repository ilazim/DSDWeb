# SPDX-License-Identifier: GPL-3.0-or-later
# Runs only tests/e2e/remote-internet.live.spec.ts against the hosted Supabase project.
# The URL and publishable key come from apps/web/.env.production (public by design). The two test accounts come from the
# environment and are never read from or written to a file here:
#   SUPABASE_TEST_EMAIL_A, SUPABASE_TEST_PASSWORD_A, SUPABASE_TEST_EMAIL_B, SUPABASE_TEST_PASSWORD_B
# Run it inside a heavy-job slot (see AGENTS.md). The spec deletes its server row at the end, even on failure.
Set-ExecutionPolicy -Scope Process Bypass -Force
. (Join-Path $PSScriptRoot '..\tools\env.ps1')
Set-Location (Join-Path $PSScriptRoot '..')
$ErrorActionPreference = 'Continue'

$file = 'apps\web\.env.production'
$values = @{}
foreach ($line in Get-Content $file -ErrorAction Stop) {
    if ($line -match '^\s*(VITE_SUPABASE_URL|VITE_SUPABASE_ANON_KEY)\s*=\s*(.*?)\s*$') {
        $values[$Matches[1]] = $Matches[2].Trim('"', "'")
    }
}
$env:SUPABASE_TEST_URL = $values['VITE_SUPABASE_URL']
$env:SUPABASE_TEST_KEY = $values['VITE_SUPABASE_ANON_KEY']

$missing = @('SUPABASE_TEST_URL', 'SUPABASE_TEST_KEY', 'SUPABASE_TEST_EMAIL_A', 'SUPABASE_TEST_PASSWORD_A', 'SUPABASE_TEST_EMAIL_B', 'SUPABASE_TEST_PASSWORD_B') |
    Where-Object { -not (Get-Item "env:$_" -ErrorAction SilentlyContinue).Value }
if ($missing) { Write-Error ("Missing: " + ($missing -join ', ')); exit 2 }

if (-not $env:DSDWEB_TEST_PORT) { $env:DSDWEB_TEST_PORT = '8797' }
corepack pnpm exec playwright test tests/e2e/remote-internet.live.spec.ts --project=chromium --workers=1 --trace=off --reporter=list 2>&1 | ForEach-Object { "$_" }
exit $LASTEXITCODE
