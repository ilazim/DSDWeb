param([int]$Seconds = 60)
$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path 'spikes\engine\downloads\dsd-neo-win\bin\dsd-neo.exe').Path
$stderr = Join-Path $PSScriptRoot 'native-reference.stderr.log'
$stdout = Join-Path $PSScriptRoot 'native-reference.stdout.log'
$radio = Start-Process -FilePath $exe -ArgumentList @('--frontend','none','-f1','-o','null','-i','rtl:0:390.45M:28:46:48:0:2') `
    -RedirectStandardError $stderr -RedirectStandardOutput $stdout -PassThru -NoNewWindow
try {
    $completed = $radio.WaitForExit($Seconds * 1000)
    if ($completed) { Write-Host "Native decoder exited early: $($radio.ExitCode)" }
} finally {
    if (!$radio.HasExited) { $radio.Kill(); $radio.WaitForExit() }
}
Get-Content $stderr -Tail 20
