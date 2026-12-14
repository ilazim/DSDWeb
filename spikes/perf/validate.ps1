param([int]$Seconds = 8)
$ErrorActionPreference = 'Continue'
. tools\env.ps1
node spikes/perf/make-iq.mjs $Seconds
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$native = 'spikes/engine/downloads/dsd-neo-win/bin/dsd-neo.exe'
$wasm = 'build/wasm/dsdneo/apps/dsd-cli/dsd-neo.js'
$cases = @{
    p25 = @('-f1','Group Voice Channel User'); dmr = @('-fs','Color Code=02 \| VC6');
    tetra = @('-fT','\[TETRA TCH/FS\] CC=1  dec_bits=274  crc=ok')
}
foreach ($rate in 1024000,2048000,2400000) {
    foreach ($mode in 'p25','dmr','tetra') {
        $stem = "spikes/perf/data/$mode-$rate-${Seconds}s"
        $flags = @('--frontend','none',$cases[$mode][0],'-Z','-o','null','--iq-replay',"$stem.iq.json")
        foreach ($runtime in 'native','node') {
            $log = "$stem-$runtime.validate.log"
            if ($runtime -eq 'native') { & $native @flags 2>&1 | ForEach-Object { "$_" } | Set-Content $log }
            else { & node $wasm @flags 2>&1 | ForEach-Object { "$_" } | Set-Content $log }
            $rc = $LASTEXITCODE
            $text = (Get-Content $log -Raw) -replace '\x1b\[[0-9;]*m', ''
            $count = [regex]::Matches($text, $cases[$mode][1]).Count
            "$mode $rate $runtime exit=$rc matches=$count"
            $text -split "`n" | Select-String 'Rate chain:|IQ replay:|metadata error' | ForEach-Object { $_.Line }
        }
    }
}
