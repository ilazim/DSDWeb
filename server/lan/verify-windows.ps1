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
    [switch]$DmrAcceptance,
    [switch]$OwnerReleased,
    [ValidateSet(60,180)][int]$LiveSeconds = 60,
    [switch]$Interactive
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $root
. tools\env.ps1
$bridge, $runner, $app = @($Bridge, $Runner, $App) | ForEach-Object { (Resolve-Path $_).Path }
if ($DmrAcceptance -and ($Interactive -or $ReceiverDistro -or $ReceiveConfig)) {
    throw '-DmrAcceptance uses the Windows receiver and its own bounded source configuration.'
}
if ($OwnerReleased -and !$DmrAcceptance) { throw '-OwnerReleased is only for -DmrAcceptance.' }
if (!$OwnerReleased -and $PSBoundParameters.ContainsKey('LiveSeconds')) { throw '-LiveSeconds requires -DmrAcceptance -OwnerReleased.' }
if ($ReceiveConfig -and (!$Interactive -or $ReceiverDistro)) { throw '-ReceiveConfig requires -Interactive and a Windows receiver.' }
if (!$ReceiveConfig -and (!$Decoder -or (!$OwnerReleased -and !$Fixtures))) { throw 'Supply -Decoder and, for replay, -Fixtures.' }
if ($DmrAcceptance) {
    $ClearAudio = $true
    $ReplayMode = 'dmr'
}
$acceptance = if ($DmrAcceptance) { if ($OwnerReleased) { 'live' } else { 'fixture' } }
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

$cert = Join-Path $work 'cert.pem'
$key = Join-Path $work 'key.pem'
$profile = Join-Path $work 'host-profile'
$process = $null
$radio = $null
$radioOwned = $false
try {
    # Make an isolated certificate. Do not install it into a system trust store; the probe verifies
    # it against this file, and the two isolated Chrome profiles pin its public key only.
    $linux = wsl.exe -d RadioFoundry-Build --exec wslpath -a $work
    if ($LASTEXITCODE) { throw 'Cannot resolve the test directory in WSL.' }
    $ErrorActionPreference = 'Continue'
    wsl.exe -d RadioFoundry-Build --exec openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' -keyout "$linux/key.pem" -out "$linux/cert.pem" 2>$null
    $ErrorActionPreference = 'Stop'
    if ($LASTEXITCODE) { throw 'Cannot create a loopback test certificate.' }
    $pin = & $node -e "const {X509Certificate,createHash}=require('node:crypto'); console.log(createHash('sha256').update(new X509Certificate(require('node:fs').readFileSync(process.argv[1])).publicKey.export({type:'spki',format:'der'})).digest('base64'))" $cert
    if ($LASTEXITCODE) { throw 'Cannot get the certificate SPKI pin.' }
    $action = if ($ReceiveConfig -or $OwnerReleased) { 'receive' } else { 'replay' }
    if ($ReceiveConfig) {
        $config = (Resolve-Path -LiteralPath $ReceiveConfig).Path
    } else {
        $decoder = (Resolve-Path -LiteralPath $Decoder).Path
        $config = Join-Path $work "$action.conf"
        $fixtureName = if ($ReplayMode -eq 'dmr') { 'dmr_voice_synth.iq.json' } else { 'p25p1_c4fm_vc.iq.json' }
        if (!$OwnerReleased) { $fixture = (Resolve-Path (Join-Path $Fixtures $fixtureName)).Path }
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
    if ($OwnerReleased) {
        @("decoder=$decoder", 'source=rtl', 'rtl_serial=00000001', 'frequency_hz=460500000', 'gain_db=20', 'ppm=+44',
            'mode=dmr', 'dmr_cc=1', 'dmr_tg=1', "timeout_seconds=$LiveSeconds") | Set-Content -Encoding UTF8 $config
    } elseif ($DmrAcceptance) {
        # Interrupt the first call mid-stream, then replay a fresh copy with its own checked header.
    @'
const fs = require('node:fs');
const path = require('node:path');
const [fixture, work] = process.argv.slice(2);
const meta = JSON.parse(fs.readFileSync(fixture, 'utf8'));
const iq = fs.readFileSync(path.join(path.dirname(fixture), meta.data_file));
const beforeGap = iq.subarray(0, Math.floor(iq.length / 4) * 2);
const event = { byte_offset: beforeGap.length, reason: 'usb_recovery', center_frequency_hz: meta.center_frequency_hz,
  capture_center_frequency_hz: meta.capture_center_frequency_hz, sample_rate_hz: meta.sample_rate_hz };
Object.assign(meta, { version: 2, contains_retunes: true, capture_retune_count: 1,
  data_file: 'acceptance.iq', data_bytes: beforeGap.length + iq.length,
  events: ['RETUNE', 'RESET'].map(kind => ({ kind, ...event })) });
fs.writeFileSync(path.join(work, meta.data_file), Buffer.concat([beforeGap, iq]));
fs.writeFileSync(path.join(work, 'acceptance.iq.json'), JSON.stringify(meta));
'@ | & $node - $fixture $work
        if ($LASTEXITCODE) { throw 'Cannot prepare the synthetic DMR acceptance fixture.' }
        $fixture = Join-Path $work 'acceptance.iq.json'
        @("decoder=$decoder", 'source=iq', "input=$fixture", 'mode=dmr', 'timeout_seconds=15') | Set-Content -Encoding UTF8 $config
    } elseif (!$ReceiveConfig) {
        @("decoder=$decoder", 'source=iq', "input=$fixture", "mode=$ReplayMode", 'timeout_seconds=15') | Set-Content -Encoding UTF8 $config
    }
    if ($ReceiverDistro) { $config = LinuxPath $config }
    $endpoint = "https://127.0.0.1:$BridgePort"
    $admin = "https://127.0.0.1:$HostPort"
    $args = @((Join-Path $work 'host-runner.mjs'), $bridge, $runner, $config, $app, $work, $state, $cert, $key, $pin, $endpoint, $admin, $profile)
    if ($ClearAudio) { $args += '--clear-pcm' } else { $args += '--telemetry' }
    $args += $action
    if ($ReceiverDistro) { $args += $ReceiverDistro }
    if ($acceptance) { $args += '-', $acceptance }
    if ($OwnerReleased) { $args += [string]$LiveSeconds }
    if ($DmrAcceptance) {
        # Avoid debug output and NetLog inherited from a developer shell. The app is served from scratch trust only.
        Remove-Item Env:DEBUG,Env:DEBUG_FILE,Env:PWDEBUG,Env:NODE_DEBUG,Env:SSLKEYLOGFILE -ErrorAction SilentlyContinue
    }
    if ($OwnerReleased) {
        $radio = [Threading.Mutex]::new($true, 'Local\DSDWeb.RtlSdr.00000001', [ref]$radioOwned)
        if (!$radioOwned -or (Get-Process -Name dsd-neo,dsdweb-headless,headless-lan-bridge -ErrorAction SilentlyContinue)) {
            throw 'The shared receiver reservation or a receiver process is busy. No receive attempt was made.'
        }
    }
    $process = Start-Process -FilePath $node -ArgumentList (($args | ForEach-Object { '"' + $_ + '"' }) -join ' ') -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $work 'host.stdout') -RedirectStandardError (Join-Path $work 'host.stderr')
    "Logs: $work" | Tee-Object -FilePath $log
    $limit = [DateTime]::UtcNow.AddSeconds(30)
    while (!(Test-Path (Join-Path $state 'ready'))) {
        if ($process.HasExited -or [DateTime]::UtcNow -ge $limit) { throw 'The loopback host did not become ready; see host.stderr.' }
        Start-Sleep -Milliseconds 100
    }
    if (!$Interactive) {
        $ErrorActionPreference = 'Continue'
        $smokeArgs = @((Join-Path $work 'smoke.mjs'), $endpoint, $state, $pin, (Join-Path $work 'probe.js'))
        $smokeArgs += $(if ($acceptance) { "--accept-$acceptance" } elseif ($ClearAudio) { '--clear-pcm' } else { '--telemetry' })
        $smokeArgs += $ReplayMode
        if ($OwnerReleased) { $smokeArgs += [string]$LiveSeconds }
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
    if ($process -and !$process.HasExited) {
        New-Item -Path (Join-Path $state 'stop.request') -ItemType File -Force | Out-Null
        if (!$process.WaitForExit(8000)) {
            $kill = Start-Process taskkill.exe -ArgumentList @('/PID', $process.Id, '/T', '/F') -Wait -PassThru -WindowStyle Hidden
            $kill.Dispose()
            if (!$process.WaitForExit(3000)) { Write-Warning 'The scoped host process did not exit.' }
        }
    }
    if ($process) { $process.Dispose() }
    Remove-Item $key,(Join-Path $state 'invite.key') -ErrorAction SilentlyContinue
    if ($radioOwned) { $radio.ReleaseMutex() }
    if ($radio) { $radio.Dispose() }
}
