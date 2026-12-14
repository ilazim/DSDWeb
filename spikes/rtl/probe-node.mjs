import { writeFileSync } from 'node:fs';
import { WebUSB } from 'usb';
import { probe } from './probe.mjs';

const result = await probe(new WebUSB({ allowAllDevices: true }));
const output = JSON.stringify(result, null, 2) + '\n';
writeFileSync(new URL('probe-node.json', import.meta.url), output);
console.log(output);
