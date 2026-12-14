import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { openSync, closeSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const exe = 'spikes/engine/downloads/dsd-neo-win/bin/dsd-neo.exe';
const port = 12341;
const log = openSync(new URL('native-retunes.stderr.log', import.meta.url), 'w');
const proc = spawn(exe, ['--frontend', 'none', '-f1', '-o', 'null', '-i', 'rtl:0:390.45M:28:46:48:0:2',
  '--rtl-udp-control', String(port)], { stdio: ['ignore', 'ignore', log], windowsHide: true });
closeSync(log);
const exited = new Promise(resolve => { proc.once('exit', resolve); proc.once('error', resolve); });
const udp = createSocket('udp4');
const hops = [];
try {
  for (let i = 0; i < 8; i++) {
    await Promise.race([delay(8000), exited]);
    if (proc.exitCode !== null || proc.pid === undefined) throw new Error(`Native decoder exited: ${proc.exitCode}`);
    const hz = i % 2 ? 390450000 : 390500000;
    const packet = Buffer.alloc(5);
    packet.writeUInt32LE(hz, 1);
    await new Promise((resolve, reject) => udp.send(packet, port, '127.0.0.1', error => error ? reject(error) : resolve()));
    hops.push({ hz, sentAt: new Date().toISOString() });
  }
  await Promise.race([delay(8000), exited]);
} finally {
  udp.close();
  if (proc.exitCode === null) proc.kill();
  await exited;
  writeFileSync(new URL('native-retunes.json', import.meta.url), JSON.stringify(hops, null, 2) + '\n');
}
