# SPDX-License-Identifier: GPL-3.0-or-later
# Puts the portable toolchain from .tools\ on PATH for this shell.
#   . tools\env.ps1
$Root = Split-Path -Parent $PSScriptRoot
$Tools = Join-Path $Root '.tools'
$env:EMSDK = Join-Path $Tools 'emsdk'
$env:EMSDK_QUIET = '1'
$env:EM_CONFIG = Join-Path $env:EMSDK '.emscripten'
$env:EM_CACHE = Join-Path $Root 'build\emscripten-cache'
$emNode = Get-ChildItem (Join-Path $env:EMSDK 'node') -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
$emPython = Get-ChildItem (Join-Path $env:EMSDK 'python') -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
if ($emNode) { $env:EMSDK_NODE = Join-Path $emNode.FullName 'node.exe' }
if ($emPython) { $env:EMSDK_PYTHON = Join-Path $emPython.FullName 'python.exe' }
$env:PATH = @(
    (Join-Path $Tools 'git\cmd'),
    (Join-Path $Tools 'cmake\bin'),
    (Join-Path $Tools 'ninja'),
    (Join-Path $Tools 'node'),
    $env:EMSDK,
    (Join-Path $env:EMSDK 'upstream\emscripten'),
    $env:PATH
) -join ';'
