param([ValidateSet('live','chrome','edge','retunes','a','smoke','matrix','recheck','hopping')][string]$Group)
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
. (Join-Path $Root 'tools\env.ps1')
$env:ELECTRON_RUN_AS_NODE = '1'
$queueExe = 'C:\Users\Inteser Lazim\AppData\Local\Programs\@openchamberelectron\OpenChamber Server.exe'
$queueJs = 'C:\Users\Inteser Lazim\AppData\Local\Programs\@openchamberelectron\resources\app.asar.unpacked\node_modules\@openchamber\web\build\bin\heavy.cjs'
$node = Join-Path $Root '.tools\node\node.exe'
$ErrorActionPreference = 'Continue'
$lock = [System.Threading.Mutex]::new($false, 'Local\DSDWeb-RTL-Hardware')
function Invoke-Run($Browser, $Source, $Seconds, $Rate = 0) {
    $label = "rtl: $Browser $Source ${Seconds}s $Rate"
    $lock.WaitOne() | Out-Null
    try {
        $reservation = & $node $queueJs wait $label
        $ticket = [regex]::Match(($reservation -join "`n"), 'claim ([a-f0-9-]+) --').Groups[1].Value
        if (!$ticket) { throw "No heavy slot for $label" }
        # A GUI-subsystem executable can return control to PowerShell early. Wait for the actual process.
        $args = '"{0}" claim {1} -- "{2}" spikes/rtl/run-radio.mjs {3} {4} {5} 48 {6}' -f $queueJs,$ticket,$node,$Browser,$Source,$Seconds,$Rate
        $job = Start-Process -FilePath $queueExe -ArgumentList $args -NoNewWindow -Wait -PassThru
        if ($job.ExitCode -ne 0) { Write-Host "$label exited $($job.ExitCode); see the run JSON" }
        & $node spikes/rtl/summarize.mjs --update-results | Out-Null
    } finally {
        $lock.ReleaseMutex()
    }
}
switch ($Group) {
    live { foreach ($Browser in 'chrome','edge') { Invoke-Run $Browser live 120 } }
    chrome { foreach ($Rate in 1024000,2048000,2400000) { foreach ($Source in 'raw','counter') { Invoke-Run chrome $Source 120 $Rate } } }
    edge { foreach ($Rate in 2400000,1024000,2048000) { foreach ($Source in 'raw','counter') { Invoke-Run edge $Source 120 $Rate } } }
    retunes { foreach ($Browser in 'chrome','edge') { Invoke-Run $Browser retunes 2 } }
    recheck {
        foreach ($Browser in 'chrome','edge') { Invoke-Run $Browser live 60 }
        Invoke-Run chrome counter 60 2400000
    }
    hopping { Invoke-Run chrome hopping 60 }
    a { foreach ($Source in 'jspi','asyncify') { Invoke-Run chrome $Source 120 2400000 } }
    smoke { Invoke-Run chrome live 8; Invoke-Run chrome raw 5 2400000; Invoke-Run edge counter 5 2400000; Invoke-Run chrome jspi 5 2400000 }
    matrix {
        foreach ($Browser in 'chrome','edge') { Invoke-Run $Browser live 120 }
        foreach ($Browser in 'chrome','edge') {
            $Rates = if ($Browser -eq 'chrome') { 1024000,2048000,2400000 } else { 2400000,1024000,2048000 }
            foreach ($Rate in $Rates) { foreach ($Source in 'raw','counter') { Invoke-Run $Browser $Source 120 $Rate } }
        }
        foreach ($Browser in 'chrome','edge') { Invoke-Run $Browser retunes 2 }
        Invoke-Run chrome jspi 120 2400000
        $Jspi = Get-Content (Join-Path $PSScriptRoot 'radio-chrome-jspi-48-2400000-120s.json') -Raw | ConvertFrom-Json
        if (!$Jspi.error -and $Jspi.report.exit -eq 0) { Invoke-Run chrome asyncify 120 2400000 }
    }
}
