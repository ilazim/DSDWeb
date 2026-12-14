# SPDX-License-Identifier: GPL-3.0-or-later
# Runs the Windows verification under a single heavy-job reservation.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'env.ps1')
$Root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $Root
New-Item -ItemType Directory -Force build | Out-Null
Start-Transcript -Path build/verify-phase1.log -Force | Out-Null
try {
    foreach ($Task in @('build:engine', 'build', 'typecheck', 'test', 'test:e2e')) {
        Write-Host "corepack pnpm $Task"
        corepack pnpm $Task 2>&1 | ForEach-Object { "$_" }
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
} finally {
    Stop-Transcript | Out-Null
}
