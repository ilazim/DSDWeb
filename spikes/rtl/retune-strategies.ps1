param([ValidateSet('explore','validate')][string]$Mode = 'explore', [string]$Strategy = 'reopen')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
. (Join-Path $root 'tools\env.ps1')
$node = Join-Path $root '.tools\node\node.exe'
$queue = 'C:\Users\Inteser Lazim\AppData\Local\Programs\@openchamberelectron\resources\app.asar.unpacked\node_modules\@openchamber\web\build\bin\heavy.cjs'

function Run-Hops($Browser, $Source, $Seconds, $Method, $Count) {
    $reservation = & $node $queue wait "rtl: $Browser $Source $Method"
    $ticket = [regex]::Match(($reservation -join "`n"), 'claim ([a-f0-9-]+) --').Groups[1].Value
    if (!$ticket) { throw 'No heavy slot' }
    & $node $queue claim $ticket -- $node spikes/rtl/run-radio.mjs $Browser $Source $Seconds 48 0 $Method $Count | Out-Host
    $suffix = if ($Source -eq 'retunes') { "-${Count}hops" } else { '' }
    $path = Join-Path $PSScriptRoot "radio-$Browser-$Source-48-0-${Seconds}s-$Method$suffix.json"
    Get-Content $path -Raw | ConvertFrom-Json
}

if ($Mode -eq 'validate') {
    $confirmed = $true
    foreach ($Browser in 'chrome','edge') {
        $result = Run-Hops $Browser retunes 2 $Strategy 20
        if (!$result.report.ready) { Write-Host 'Dongle did not open in a new session; stopping'; exit 1 }
        if ($result.error -or $result.latency.count -ne 20) { $confirmed = $false }
    }
    if ($confirmed) { Run-Hops chrome hopping 60 $Strategy 0 | Out-Null }
    exit
}

foreach ($Method in 'backoff','reset','reopen') {
    $result = Run-Hops chrome retunes 2 $Method 10
    if (!$result.error -and $result.latency.count -eq 10) { Write-Host "Successful strategy: $Method"; break }
    if (!$result.report.ready) { Write-Host 'Dongle did not open in a new session; stopping'; break }
}
