# Clones the third-party sources into third_party\ at their pinned releases and applies DSDWeb's
# patch series (patches\<name>\*.patch) on a local branch. Existing folders are left alone.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\fetch-third-party.ps1 [-Dest <folder>]
param([string]$Dest)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
. (Join-Path $Root 'tools\env.ps1')
if (-not $Dest) { $Dest = Join-Path $Root 'third_party' }
New-Item -ItemType Directory -Force -Path $Dest | Out-Null

$Deps = @(
    @{ Name = 'dsd-neo'; Url = 'https://github.com/arancormonk/dsd-neo.git'; Tag = 'v2.14.1';
       Commit = 'da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6'; Branch = 'dsdweb/wasm' },
    @{ Name = 'mbelib-neo'; Url = 'https://github.com/arancormonk/mbelib-neo.git'; Tag = 'v2.6.15';
       Commit = 'ee5c8c3434079a4d8c892751b6ac18758df09eb5' },
    @{ Name = 'libsndfile'; Url = 'https://github.com/libsndfile/libsndfile.git'; Tag = '1.2.2';
       Commit = '72f6af15e8f85157bd622ed45b979025828b7001' }
)

$Git = @('-c', 'user.name=DSDWeb', '-c', 'user.email=dsdweb@localhost', '-c', 'advice.detachedHead=false',
    '-c', 'core.autocrlf=false')
# git reports progress on stderr, which Windows PowerShell would turn into errors; exit codes are checked instead.
$ErrorActionPreference = 'Continue'
foreach ($d in $Deps) {
    $dir = Join-Path $Dest $d.Name
    if (Test-Path $dir) { Write-Host "exists  $($d.Name) (skipped)"; continue }
    Write-Host "clone   $($d.Name) $($d.Tag)"
    git @Git clone --quiet --depth 1 --branch $d.Tag $d.Url $dir 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw "$($d.Name): clone failed" }
    git -C $dir config core.autocrlf false
    $head = (git -C $dir rev-parse HEAD).Trim()
    if ($head -ne $d.Commit) { throw "$($d.Name): tag $($d.Tag) is $head, expected $($d.Commit)" }
    $patchDir = Join-Path $Root "patches\$($d.Name)"
    $patches = @(Get-ChildItem $patchDir -Filter '*.patch' -ErrorAction SilentlyContinue | Sort-Object Name)
    if ($patches.Count -gt 0) {
        git -C $dir tag dsdweb-base $d.Commit
        git -C $dir switch --quiet -c $d.Branch 2>&1 | ForEach-Object { "$_" }
        Write-Host "patch   $($d.Name): $($patches.Count) patch(es) on branch $($d.Branch)"
        git @Git -C $dir am --quiet --committer-date-is-author-date @($patches.FullName) 2>&1 | ForEach-Object { "$_" }
        if ($LASTEXITCODE -ne 0) { throw "$($d.Name): git am failed" }
    }
}
Write-Host 'done'
exit 0
