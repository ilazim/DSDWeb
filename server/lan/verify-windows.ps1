# SPDX-License-Identifier: GPL-3.0-or-later
param(
    [Parameter(Mandatory)][string]$Bridge,
    [Parameter(Mandatory)][string]$Runner,
    [string]$Decoder,
    [string]$Fixtures,
    [Parameter(Mandatory)][string]$App,
    [int]$BridgePort = 18876,
    [int]$HostPort = 18877,
    [switch]$ClearAudio,
    [ValidateSet('p25-phase1','dmr')][string]$ReplayMode = 'p25-phase1',
    [string]$ReceiveConfig,
    [string]$ReceiverDistro,
    [switch]$Interactive
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $root
. tools\env.ps1
$bridge, $runner, $app = @($Bridge, $Runner, $App) | ForEach-Object { (Resolve-Path $_).Path }
if ($ReceiveConfig -and (!$Interactive -or $ReceiverDistro)) { throw '-ReceiveConfig requires -Interactive and a Windows receiver.' }
if (!$ReceiveConfig -and (!$Decoder -or !$Fixtures)) { throw 'Replay requires -Decoder and -Fixtures.' }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$esbuild = (Resolve-Path 'node_modules\.pnpm\esbuild@0.27.7\node_modules\esbuild\lib\main.js').Path
$work = Join-Path $root ('build\headless-lan-smoke-' + [Guid]::NewGuid().ToString('N'))
$state = Join-Path $work 'state'
New-Item -ItemType Directory -Path $work,$state | Out-Null
$log = Join-Path $work 'smoke.log'
$env:HEADLESS_LAN_ESBUILD = $esbuild
$env:HEADLESS_LAN_BUILD = $work
@'
const esbuild = require(process.env.HEADLESS_LAN_ESBUILD);
esbuild.buildSync({ entryPoints: ['server/lan/host-page.ts', 'server/lan/probe.ts'], bundle: true, format: 'iife', outdir: process.env.HEADLESS_LAN_BUILD });
esbuild.buildSync({ entryPoints: ['server/lan/host-runner.ts', 'server/lan/smoke.ts'], bundle: true, format: 'esm', platform: 'node', packages: 'external', outExtension: { '.js': '.mjs' }, outdir: process.env.HEADLESS_LAN_BUILD });
'@ | & $node
if ($LASTEXITCODE) { exit $LASTEXITCODE }
Copy-Item server/lan/host.html $work

# Make an isolated certificate. Do not install it into a system trust store; the probe verifies
# it against this file, and the two isolated Chrome profiles pin its public key only.
$linux = wsl.exe -d RadioFoundry-Build --exec wslpath -a $work
if ($LASTEXITCODE) { throw 'Cannot resolve the test directory in WSL.' }
$ErrorActionPreference = 'Continue'
wsl.exe -d RadioFoundry-Build --exec openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' -keyout "$linux/key.pem" -out "$linux/cert.pem" 2>$null
$ErrorActionPreference = 'Stop'
if ($LASTEXITCODE) { throw 'Cannot create a loopback test certificate.' }
$cert = Join-Path $work 'cert.pem'
$key = Join-Path $work 'key.pem'
$pin = & $node -e "const {X509Certificate,createHash}=require('node:crypto'); console.log(createHash('sha256').update(new X509Certificate(require('node:fs').readFileSync(process.argv[1])).publicKey.export({type:'spki',format:'der'})).digest('base64'))" $cert
if ($LASTEXITCODE) { throw 'Cannot get the certificate SPKI pin.' }
$action = if ($ReceiveConfig) { 'receive' } else { 'replay' }
if ($ReceiveConfig) {
    $config = (Resolve-Path -LiteralPath $ReceiveConfig).Path
} else {
    $decoder = (Resolve-Path -LiteralPath $Decoder).Path
    $config = Join-Path $work 'replay.conf'
    $fixtureName = if ($ReplayMode -eq 'dmr') { 'dmr_voice_synth.iq.json' } else { 'p25p1_c4fm_vc.iq.json' }
    $fixture = (Resolve-Path (Join-Path $Fixtures $fixtureName)).Path
}
if ($ReceiverDistro) {
    function LinuxPath([string]$Path) {
        $translated = wsl.exe -d $ReceiverDistro --exec wslpath -a $Path
        if ($LASTEXITCODE) { throw 'Cannot translate the receiver path for WSL.' }
        return $translated
    }
    $runner = LinuxPath $runner
    $decoder = LinuxPath $decoder
    $fixture = LinuxPath $fixture
}
if (!$ReceiveConfig) {
    @("decoder=$decoder", 'source=iq', "input=$fixture", "mode=$ReplayMode", 'timeout_seconds=15') | Set-Content -Encoding UTF8 $config
}
if ($ReceiverDistro) { $config = LinuxPath $config }
$endpoint = "https://127.0.0.1:$BridgePort"
$admin = "https://127.0.0.1:$HostPort"
$profile = Join-Path $work 'host-profile'
$args = @((Join-Path $work 'host-runner.mjs'), $bridge, $runner, $config, $app, $work, $state, $cert, $key, $pin, $endpoint, $admin, $profile)
if ($ClearAudio) { $args += '--clear-pcm' } else { $args += '--telemetry' }
$args += $action
if ($ReceiverDistro) { $args += $ReceiverDistro }
$process = Start-Process -FilePath $node -ArgumentList (($args | ForEach-Object { '"' + $_ + '"' }) -join ' ') -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $work 'host.stdout') -RedirectStandardError (Join-Path $work 'host.stderr')
try {
    "Logs: $work" | Tee-Object -FilePath $log
    $limit = [DateTime]::UtcNow.AddSeconds(30)
    while (!(Test-Path (Join-Path $state 'ready'))) {
        if ($process.HasExited -or [DateTime]::UtcNow -ge $limit) { throw 'The loopback host did not become ready; see host.stderr.' }
        Start-Sleep -Milliseconds 100
    }
    if (!$Interactive) {
        $ErrorActionPreference = 'Continue'
        $smokeArgs = @((Join-Path $work 'smoke.mjs'), $endpoint, $state, $pin, (Join-Path $work 'probe.js'))
        $smokeArgs += $(if ($ClearAudio) { '--clear-pcm' } else { '--telemetry' })
        $smokeArgs += $ReplayMode
        & $node @smokeArgs 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $log -Append
        exit $LASTEXITCODE
    }
    "Client URL: $endpoint"
    "Test certificate SPKI pin: $pin"
    "In a fresh Chrome profile, launch with --ignore-certificate-errors-spki-list=$pin"
    function Request([string]$Command) {
        $request = Join-Path $state "$Command.request"
        $done = Join-Path $state "$Command.done"
        New-Item -Path $request -ItemType File | Out-Null
        $deadline = [DateTime]::UtcNow.AddSeconds(25)
        while (!(Test-Path $done)) {
            if ($process.HasExited -or [DateTime]::UtcNow -ge $deadline) { throw 'The local operation did not finish; see host.stderr.' }
            Start-Sleep -Milliseconds 100
        }
        $response = Get-Content -LiteralPath $done -Raw
        Remove-Item -LiteralPath $done
        return $response
    }
    $receiving = $false
    $receiverDone = Join-Path $state "$action.done"
    while (!$process.HasExited) {
        $prompt = if ($ClearAudio) { "issue, issue-audio, $action, counts, revoke or stop" } else { "issue, $action, counts, revoke or stop" }
        $command = ([string](Read-Host $prompt)).Trim().ToLowerInvariant()
        if ($receiving -and (Test-Path -LiteralPath $receiverDone)) {
            Get-Content -LiteralPath $receiverDone -Raw
            Remove-Item -LiteralPath $receiverDone
            $receiving = $false
        }
        switch ($command) {
            { $_ -eq 'issue' -or ($ClearAudio -and $_ -eq 'issue-audio') } {
                if (Test-Path (Join-Path $state 'invite.key')) { 'Revoke the current invite before issuing another.'; break }
                Request $_ | Out-Null
                "Private invite file: $(Join-Path $state 'invite.key')"
            }
            { $_ -eq $action } {
                if ($receiving) { 'Receiver is already running.'; break }
                New-Item -Path (Join-Path $state "$action.request") -ItemType File | Out-Null
                $receiving = $true
                'Receiver start requested.'
            }
            'counts' { Request 'counts' }
            'revoke' { Request 'revoke' | Out-Null; 'Invite revoked.' }
            'stop' { return }
        }
    }
    exit 1
} finally {
    if (!$process.HasExited) {
        New-Item -Path (Join-Path $state 'stop.request') -ItemType File -Force | Out-Null
        if (!$process.WaitForExit(8000)) {
            taskkill.exe /PID $process.Id /T /F | Out-Null
            $process.WaitForExit(3000) | Out-Null
        }
    }
    $process.Dispose()
    Remove-Item $key,(Join-Path $state 'invite.key') -ErrorAction SilentlyContinue
}
