# SPDX-License-Identifier: GPL-3.0-or-later
# Compatibility entry point for initializing the pinned submodules.
$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
. (Join-Path $Root 'tools\env.ps1')
git -C $Root submodule update --init --recursive 2>&1 | ForEach-Object { "$_" }
exit $LASTEXITCODE
