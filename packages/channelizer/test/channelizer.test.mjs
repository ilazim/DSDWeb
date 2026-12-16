// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, it } from 'vitest';
import { createReferenceChannelizer, createWasmChannelizer } from '@dsdweb/channelizer';
import { buildKernel, emsdkAvailable, kernelUpToDate } from '../build.mjs';
import { checkFiltering, checkGeometryAndTones, checkModulation, checkResetAndJoin } from './checks.mjs';

let wasm;
const artifact = new URL('../dist/channelizer.wasm', import.meta.url);
const canRunWasm = emsdkAvailable() || kernelUpToDate();
beforeAll(() => {
  if (!canRunWasm) return;
  if (!kernelUpToDate()) buildKernel();
  wasm = new WebAssembly.Module(readFileSync(artifact));
}, 120_000);

it('reference: tunes across the span, filters and keeps a continuous clock', () => {
  checkGeometryAndTones(createReferenceChannelizer);
  checkFiltering(createReferenceChannelizer);
  checkResetAndJoin(createReferenceChannelizer);
}, 20_000);

it.skipIf(!canRunWasm)('wasm: tunes across the span, filters and keeps a continuous clock', () => {
  const create = () => createWasmChannelizer(wasm);
  checkGeometryAndTones(create);
  checkFiltering(create);
  checkResetAndJoin(create);
  expect(checkModulation(createReferenceChannelizer, create).maxDifference).toBeLessThan(0.000_03);
}, 20_000);

it.skipIf(!canRunWasm)('runs the worker against real shared rings in Node', () => {
  const script = fileURLToPath(new URL('./channelizer.node.mjs', import.meta.url));
  const child = spawnSync(process.execPath, ['--test', '--test-name-pattern', '^worker publishes', script], {
    encoding: 'utf8', timeout: 10_000,
  });
  if (child.error) throw child.error;
  expect(child.status, child.stdout + child.stderr).toBe(0);
  expect(child.stdout).toMatch(/worker publishes lead-in/);
});
