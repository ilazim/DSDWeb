import { writeFileSync } from 'node:fs';
import { setInterval, clearInterval } from 'node:timers';
import { WebUSB } from 'usb';
import { rawCounter } from './raw-counter.mjs';

if (!process.env.OPENCHAMBER_HEAVY_RUN_TICKET) throw new Error('Run the counter measurement in a claimed heavy slot');
const seconds = Number(process.argv[2] ?? '5');
if (!(seconds > 0)) throw new Error('Duration must be positive');
const usb = new WebUSB({ allowAllDevices: true });
const results = [];
// Keep the process alive while the native WebUSB binding has a pending bulk read.
const keepAlive = setInterval(() => {}, 1000);
try {
  for (const rate of [1_024_000, 2_048_000, 2_400_000]) {
    results.push(await rawCounter(usb, rate, seconds));
    const json = JSON.stringify(results, null, 2) + '\n';
    writeFileSync(new URL(`raw-node-${seconds}s.json`, import.meta.url), json);
  }
} finally {
  clearInterval(keepAlive);
}
console.log(results);
