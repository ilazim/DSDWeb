$ErrorActionPreference = 'Stop'
. tools\env.ps1
Add-Type -Path "$PSScriptRoot\Job.cs"
$spec = [Console]::ReadLine() | ConvertFrom-Json
$job = [PerfJob]::new([string]$spec.command, [int]$spec.cap)
try {
    while ($true) {
        $action = [Console]::ReadLine()
        if ($null -eq $action -or $action -eq 'quit') { break }
        if ($action -ne 'sample') { throw "Unknown action: $action" }
        [Console]::WriteLine(($job.Sample() | ConvertTo-Json -Compress))
    }
} finally {
    $job.Dispose()
}
