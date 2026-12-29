// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { mockRadioWorker } from './fake-radio';
import type {} from './worker-page';

test('RTL-SDR grants drive concurrent WASM voice lanes and reuse a released lane for a distinct carrier', async ({ page }, info) => {
  await page.goto('/tests/e2e/worker.html');
  await page.waitForFunction(() => typeof window.playReceiverSpan === 'function');
  const result = await page.evaluate(() => window.playReceiverSpan());
  await info.attach('Receiver span', { body: JSON.stringify(result), contentType: 'application/json' });
  expect(result.errors).toEqual([]);
  expect(result.tunes).toEqual([600_288_000]);
  expect(result.audio).toEqual(expect.arrayContaining([
    expect.objectContaining({ freqHz: 600_150_000, slot: 0, tg: 100, src: 1001 }),
    expect.objectContaining({ freqHz: 600_150_000, slot: 1, tg: 101, src: 1002 }),
    expect.objectContaining({ freqHz: 600_400_000, slot: 0, tg: 102, src: 1003 }),
    expect.objectContaining({ freqHz: 600_325_000, slot: 0, tg: 103, src: 1004 }),
  ]));
  const first = [100, 101, 102].map(tg => result.audio.find(call => call.tg === tg)!);
  expect(first[0].lane).toBe(first[1].lane);
  expect(first[0].lane).not.toBe(first[2].lane);
  expect(new Set(first.map(call => call.decoderCallId)).size).toBe(3);
  const overlap = Math.max(...first.map(call => call.samplePos));
  const overlapEnd = Math.min(...first.map(call => call.lastSamplePos));
  expect(overlapEnd).toBeGreaterThan(overlap);
  expect(result.grants.some(grant => grant.samplePos > overlap && grant.samplePos < overlapEnd)).toBe(true);
  expect(result.ended).toEqual(expect.arrayContaining([100, 101, 102]));
  const next = result.audio.find(call => call.tg === 103)!;
  const previous = first.find(call => call.lane === next.lane)!;
  expect(previous).toBeDefined();
  expect(next.generation).toBeGreaterThan(previous.generation);
  expect(next.decoderCallId).not.toBe(previous.decoderCallId);
  expect(next.samplePos).toBeGreaterThan(Math.max(...first.map(call => call.lastSamplePos)));
  for (const hz of [600_000_000, 600_150_000, 600_400_000]) {
    expect(result.peakFrequencies.some(peak => Math.abs(peak - hz) < 12_500)).toBe(true);
  }
});

test('Monitor plays and records span calls from a fake RTL-SDR when opted in', async ({ page }, info) => {
  await page.addInitScript(() => {
    const device = { productName: 'Fake RTL-SDR', serialNumber: 'span-fixture', vendorId: 0x0bda, productId: 0x2838 };
    const usb = Object.assign(new EventTarget(), { getDevices: async () => [device], requestDevice: async () => device });
    Object.defineProperty(navigator, 'usb', { value: usb });
    localStorage.setItem('dsdweb.rtl-settings', JSON.stringify({ frequencyHz: 600_000_000, ppm: 0, sampleRate: 1_152_000 }));
  });
  await mockRadioWorker(page);
  await page.route('**/fixture-span.cu8', route => route.fulfill({ path: resolve('build/test-results/wav/dmr-span.cu8') }));
  await page.goto(String(info.config.metadata.previewURL));
  await page.getByRole('tab', { name: 'Channel maps' }).click();
  await page.getByLabel('Import channel map CSV').setInputFiles({ name: 'fixture.csv', mimeType: 'text/csv',
    buffer: Buffer.from('channel_number,frequency_hz,name,mode\n3,600150000,A,dmr\n5,600400000,B,dmr\n') });
  await expect(page.getByText('Saved fixture.csv in this browser.')).toBeVisible();
  await page.getByRole('tab', { name: 'Monitor' }).click();
  await page.getByLabel('Input source').selectOption('rtl-sdr');
  await page.getByLabel('Decode mode').selectOption('dmr');
  const optIn = page.getByLabel('Simultaneous trunking');
  await expect(optIn).not.toBeChecked();
  await optIn.check();
  await page.getByLabel('Record decoded calls').check();
  await page.getByRole('button', { name: 'Connect' }).click();
  const lanes = page.getByRole('list', { name: 'Voice decoders' });
  await expect(lanes.getByText('600.150000 MHz')).toBeVisible();
  await expect(lanes.getByText('600.400000 MHz')).toBeVisible();
  const playback = page.getByLabel('Voice playback');
  await expect(playback).toHaveValue('priority');
  await playback.selectOption('mix');
  await expect(playback).toHaveValue('mix');
  await expect(lanes.getByText(/Slot 2 · TG 101 · Source 1002/)).toBeVisible();
  await expect(lanes.getByText(/Slot 1 · TG 102 · Source 1003/)).toBeVisible();
  await expect(page.getByText('Playing', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Stopped');
  await page.getByRole('tab', { name: 'Recordings' }).click();
  const recordings = page.getByRole('list', { name: 'Saved recordings' });
  await expect(recordings.getByText(/slot2_TG101_src1002_/)).toBeVisible();
  await expect(recordings.getByText(/slot1_TG102_src1003_/)).toBeVisible();
});

test('Monitor decodes overlapping conventional VFOs without a control channel', async ({ page }, info) => {
  await page.addInitScript(() => {
    const device = { productName: 'Fake RTL-SDR', serialNumber: 'multi-vfo-fixture', vendorId: 0x0bda, productId: 0x2838 };
    const usb = Object.assign(new EventTarget(), { getDevices: async () => [device], requestDevice: async () => device });
    Object.defineProperty(navigator, 'usb', { value: usb });
    localStorage.setItem('dsdweb.rtl-settings', JSON.stringify({ frequencyHz: 390_500_000, ppm: 0, sampleRate: 1_152_000 }));
  });
  await mockRadioWorker(page);
  await page.route('**/fixture-span.cu8', route => route.fulfill({ path: resolve('build/test-results/wav/dmr-multi-vfo.cu8'),
    headers: { 'x-fixture-center': '600275000', 'x-fixture-rate': '1024000' } }));
  await page.goto(String(info.config.metadata.previewURL));
  const input = page.getByLabel('Input source');
  await input.selectOption('rtl-sdr-multi-vfo');
  await page.getByLabel('VFO 1 frequency (MHz)').fill('600.15');
  await page.getByRole('button', { name: 'Add VFO' }).click();
  await page.getByLabel('VFO 2 frequency (MHz)').fill('600.4');
  await expect(page.getByText('600.275000 MHz', { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel('Allow remote start and mode changes')).toHaveCount(0);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('status')).toHaveText('Decoding');
  await expect(page.getByLabel('VFO 1 frequency (MHz)')).toBeDisabled();
  const lanes = page.getByRole('list', { name: 'VFO decoders' });
  const first = lanes.getByRole('listitem', { name: '600.150000 MHz' });
  const second = lanes.getByRole('listitem', { name: '600.400000 MHz' });
  await expect(first.getByText('Ready')).toBeVisible();
  await expect(second.getByText('Ready')).toBeVisible();
  const solo = first.getByRole('button', { name: 'Solo 600.150000 MHz' });
  await solo.click();
  await expect(solo).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => lanes.evaluate(list => [
    'Slot 1 · TG 100 · Source 1001', 'Slot 2 · TG 101 · Source 1002', 'Slot 1 · TG 102 · Source 1003',
  ].every(call => list.textContent?.includes(call)))).toBe(true);
  await expect(page.getByText('Playing', { exact: true })).toBeVisible();
  await solo.click();
  await expect(solo).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Stopped');
  await page.getByRole('button', { name: 'Remove VFO 2' }).click();
  await input.selectOption('rtl-sdr');
  await expect(page.getByLabel('Frequency (MHz)', { exact: true })).toHaveValue('390.5');
  await expect(page.getByLabel('Sample rate (MS/s)')).toHaveValue('1.152');
  await input.selectOption('rtl-sdr-multi-vfo');
  await expect(page.getByLabel('VFO 1 frequency (MHz)')).toHaveValue('600.15');
  await expect(page.getByLabel('VFO 2 frequency (MHz)')).toHaveCount(0);
  await page.getByRole('button', { name: 'Add VFO' }).click();
  await page.getByLabel('VFO 2 frequency (MHz)').fill('600.4');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(first.getByText('Ready')).toBeVisible();
  await expect(second.getByText('Ready')).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Stopped');
});
