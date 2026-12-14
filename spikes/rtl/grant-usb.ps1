# One-time WebUSB grant for the RTL-SDR in the spike profiles (needs a human click).
# Opens connect.html in Chrome, then Edge, each with its persistent profile in spikes\rtl\profiles,
# waits until each window is closed, then prints whether the profile holds a grant for the dongle.
# Starts `node spikes/server.mjs 8789` for the duration if nothing serves that port yet.
$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$Url = 'http://localhost:8789/spikes/rtl/connect.html'
$server = $null
try { Invoke-WebRequest $Url -UseBasicParsing -TimeoutSec 5 | Out-Null } catch {
    $server = Start-Process (Join-Path $Root '.tools\node\node.exe') -PassThru -WindowStyle Hidden `
        -ArgumentList @((Join-Path $Root 'spikes\server.mjs'), '8789')
    Start-Sleep -Seconds 2
}
$Browsers = [ordered]@{
    chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
    edge   = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
}
foreach ($name in $Browsers.Keys) {
    $profile = Join-Path $PSScriptRoot "profiles\$name"
    $p = Start-Process $Browsers[$name] -PassThru -ArgumentList @(
        "--user-data-dir=`"$profile`"", '--no-first-run', '--no-default-browser-check', $Url)
    $p.WaitForExit()
    Start-Sleep -Seconds 2
    $prefs = Join-Path $profile 'Default\Preferences'
    $granted = $false
    if (Test-Path $prefs) {
        $exceptions = (Get-Content $prefs -Raw | ConvertFrom-Json).profile.content_settings.exceptions
        foreach ($key in @($exceptions.PSObject.Properties.Name | Where-Object { $_ -match 'usb' })) {
            $text = $exceptions.$key | ConvertTo-Json -Depth 10 -Compress
            if ($text -match 'localhost:8789' -and $text -match '3034|0bda|RTL') { $granted = $true }
        }
    }
    "{0}: WebUSB grant for the RTL-SDR {1}" -f $name, $(if ($granted) { 'saved' } else { 'NOT found' })
}
if ($server) { Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
