# SPDX-License-Identifier: GPL-3.0-or-later
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Account,
    [string]$Node = 'C:\ProgramData\DSDWeb\runtime\node.exe',
    [string]$Package = 'C:\ProgramData\DSDWeb\package',
    [string]$Config = 'C:\ProgramData\DSDWeb\private\host.json'
)

$ErrorActionPreference = 'Stop'
$machine, $user = $Account -split '\\', 2
if ($machine -ine $env:COMPUTERNAME -or !$user -or $user -match '[\\/@]') {
    throw 'Specify a dedicated standard local account as COMPUTERNAME\username.'
}

foreach ($path in $Node, $Package, $Config) {
    if ($path -notmatch '^[A-Za-z]:\\' -or $path -match '["%\r\n]') {
        throw 'Use absolute local paths without quotes, percent signs or line breaks.'
    }
}
$launcher = Join-Path $Package 'receiver-host.mjs'
foreach ($path in $Node, $launcher, $Config) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing required file: $path" }
}
if ([IO.Path]::GetExtension($Node) -ine '.exe') { throw 'Point Node at node.exe.' }

$action = New-ScheduledTaskAction -Execute $Node -Argument ('"{0}" serve "{1}"' -f $launcher, $Config) `
    -WorkingDirectory $Package
$principal = New-ScheduledTaskPrincipal -UserId $Account -LogonType Password -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

# Only return the definition. Registration and provisioning are separate operator actions.
New-ScheduledTask -Action $action -Principal $principal -Trigger $trigger -Settings $settings `
    -Description 'DSDWeb headless LAN receiver. Use the local host stop command before ending this task.'
