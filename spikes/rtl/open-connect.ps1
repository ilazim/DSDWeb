param([ValidateSet('chrome', 'edge')][string]$Browser = 'chrome')
$ErrorActionPreference = 'Stop'
$Exe = if ($Browser -eq 'chrome') {
    'C:\Program Files\Google\Chrome\Application\chrome.exe'
} else {
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
}
$Profile = Join-Path $PSScriptRoot "profiles\$Browser"
& $Exe "--user-data-dir=$Profile" --no-first-run --no-default-browser-check http://localhost:8789/spikes/rtl/connect.html
