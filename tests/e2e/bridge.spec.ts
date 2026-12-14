// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { readPcm16Wav } from '../../packages/inputs/src/wav';

const executable = process.env.DSDWEB_BRIDGE_BIN;
test.skip(!executable, 'Set DSDWEB_BRIDGE_BIN to the built Go bridge');

async function fakeTCP(peer: (socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    peer(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Cannot listen for test input');
  return {
    endpoint: `127.0.0.1:${address.port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function launchBridge(args: string[]) {
  const child = spawn(resolve(executable!), ['-port', '0', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const close = async () => { child.kill(); await closed; };
  try {
    const connection = await new Promise<{ url: string; token: string }>((resolve, reject) => {
      let url = '';
      const timeout = setTimeout(() => reject(new Error(`Bridge startup timed out: ${stderr}`)), 5000);
      child.once('error', reject);
      child.once('close', () => reject(new Error(`Bridge exited: ${stderr}`)));
      lines.on('close', () => clearTimeout(timeout));
      lines.on('line', line => {
        if (line.startsWith('Bridge URL: ')) url = line.slice('Bridge URL: '.length);
        if (url && line.startsWith('Pairing token: ')) {
          clearTimeout(timeout);
          resolve({ url, token: line.slice('Pairing token: '.length) });
        }
      });
    });
    return { ...connection, close };
  } catch (error) { await close(); throw error; }
}

async function fillBridge(page: Page, origin: string, bridge: { url: string; token: string }) {
  await page.goto(origin);
  await page.getByLabel('Input source').selectOption('bridge');
  await page.getByLabel('Bridge URL').fill(bridge.url);
  await page.getByLabel('Pairing token').fill(bridge.token);
}

test('browser pairs with rtl_tcp and tunes through the decoder', async ({ page }, info) => {
  const controls: [number, number][] = [];
  let samplesSent = 0;
  const rtl = await fakeTCP(socket => {
    socket.write(Buffer.from([0x52, 0x54, 0x4c, 0x30, 0, 0, 0, 5, 0, 0, 0, 29]));
    const iq = Buffer.alloc(16384, 128);
    const timer = setInterval(() => {
      if (!socket.writableNeedDrain) { socket.write(iq); samplesSent += iq.length; }
    }, 8);
    socket.once('close', () => clearInterval(timer));
    let rest = Buffer.alloc(0);
    socket.on('data', data => {
      rest = Buffer.concat([rest, data]);
      while (rest.length >= 5) {
        controls.push([rest[0], rest.readUInt32BE(1)]);
        rest = rest.subarray(5);
      }
    });
  });
  try {
    const bridge = await launchBridge(['-mode', 'rtl-tcp', '-endpoint', rtl.endpoint]);
    try {
      await fillBridge(page, String(info.config.metadata.previewURL), bridge);
      await page.getByLabel('Bridge frequency (MHz)').fill('390.45');
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('Decoding');
      await expect.poll(() => samplesSent).toBeGreaterThan(128_000);
      await expect.poll(() => controls.filter(([code]) => code === 1).length).toBeGreaterThan(0);
      const initial = controls.find(([code]) => code === 1)![1];
      await page.getByLabel('Bridge frequency (MHz)').fill('390.5');
      await page.getByRole('button', { name: 'Tune bridge' }).click();
      await expect.poll(() => controls.some(([code, value]) => code === 1 && value === initial + 50_000)).toBe(true);
      await page.getByRole('button', { name: 'Stop', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('Stopped');
    } finally { await bridge.close(); }
  } finally { await rtl.close(); }
});

test('browser decodes bridge PCM and sends a native rigctl retune', async ({ page }, info) => {
  const wav = readPcm16Wav(new Uint8Array(await readFile('build/test-results/wav/p25p1_c4fm_vc.wav')));
  const pcm = Buffer.from(wav.samples.buffer, wav.samples.byteOffset, wav.samples.byteLength);
  const audio = await fakeTCP(socket => {
    void (async () => {
      await sleep(500);
      for (let offset = 0; offset < pcm.length && !socket.destroyed; offset += 1920) {
        socket.write(pcm.subarray(offset, offset + 1920));
        await sleep(20);
      }
      const silence = Buffer.alloc(1920);
      while (!socket.destroyed) {
        if (!socket.writableNeedDrain) socket.write(silence);
        await sleep(20);
      }
    })();
  });
  let frequency = 390_450_000;
  const rig = await fakeTCP(socket => {
    const lines = createInterface({ input: socket });
    lines.on('error', () => {});
    lines.on('line', line => {
      if (line.startsWith('F ')) {
        frequency = Number(line.slice(2));
        socket.write('RPRT 0\n');
      } else if (line === 'f') socket.write(`${frequency}\n`);
      else if (line === 'm') socket.write('FM\n12000\n');
      else socket.write(line.startsWith('M ') ? 'RPRT 0\n' : 'RPRT -1\n');
    });
  });
  try {
    const bridge = await launchBridge(['-mode', 'pcm-tcp', '-endpoint', audio.endpoint, '-rigctl', rig.endpoint]);
    try {
      await fillBridge(page, String(info.config.metadata.previewURL), bridge);
      await page.getByLabel('Decode mode').selectOption('p25-phase1');
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('Decoding');
      await expect(page.getByRole('article', { name: /Slot \d+ call/ }).getByText('TG 1', { exact: true })).toBeVisible();
      await page.getByLabel('Bridge frequency (MHz)').fill('390.5');
      await page.getByRole('button', { name: 'Tune bridge' }).click();
      await expect.poll(() => frequency).toBe(390_500_000);
      await expect(page.getByRole('button', { name: 'Enable trunking' })).toBeEnabled();
      await page.getByRole('button', { name: 'Enable trunking' }).click();
      await expect(page.getByRole('button', { name: 'Disable trunking' })).toBeVisible();
      await page.getByRole('button', { name: 'Stop', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('Stopped');
    } finally { await bridge.close(); }
  } finally { await Promise.all([audio.close(), rig.close()]); }
});
