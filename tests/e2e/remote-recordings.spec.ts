// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { openApp, pair } from './remote-helpers';

test('client browses, plays and downloads an OPFS call, and losing the role clears playback', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [{ page: host, context: hostContext }, { page: client, context: clientContext }] = await Promise.all([
    openApp(browser, url), openApp(browser, url),
  ]);
  try {
    await host.getByLabel('Record decoded calls').check();
    await host.getByLabel('WAV file', { exact: true }).setInputFiles(resolve('build/test-results/wav/p25p1_c4fm_vc.wav'));
    await host.getByLabel('Decode mode').selectOption('p25-phase1');
    await host.getByRole('button', { name: 'Start decode' }).click();
    await expect(host.getByRole('status')).toHaveText('Replay complete', { timeout: 15_000 });
    await host.getByRole('tab', { name: 'Recordings' }).click();
    const saved = host.getByRole('listitem').filter({ hasText: /P25p1_slot1_TG1_src1_.*\.wav/ });
    await expect(saved).toBeVisible();
    const [local] = await Promise.all([host.waitForEvent('download'), saved.getByRole('button', { name: 'Download' }).click()]);
    const wav = await readFile((await local.path())!);

    // A legacy host capture and a recording made from remote audio are both local-only, even if they are valid WAVs.
    await host.evaluate(async (bytes) => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('dsdweb-call-recordings');
      for (const name of ['2026-12-16T00-00-00.000Z_P25p1_slot1_TG99_src1_00000000.wav', 'remote_test.wav']) {
        const writer = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await writer.write(Uint8Array.from(bytes));
        await writer.close();
      }
    }, [...wav]);
    await host.reload();
    await pair(host, client, 'Operator', 'Recording test client');
    const recordings = client.getByRole('region', { name: 'Host recordings' });
    await recordings.getByRole('button', { name: 'Load latest recordings' }).click();
    const row = recordings.getByRole('listitem').filter({ hasText: 'TG 1' });
    await expect(row, 'The unencrypted single-slot capture should be shareable').toBeVisible().catch(async (error) => {
      const [hostRecords, browserResult] = await Promise.all([
        host.evaluate(async () => {
          const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('dsdweb-call-recordings');
          const names: string[] = [];
          for await (const handle of (dir as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> }).values()) {
            names.push(handle.name);
          }
          return names;
        }),
        recordings.innerText({ timeout: 2_000 }),
      ]);
      await info.attach('Host recordings diagnostic', { body: JSON.stringify({ hostRecords, browserResult }), contentType: 'application/json' });
      throw error;
    });
    await expect(recordings.getByRole('listitem')).toHaveCount(1);
    await row.getByRole('button', { name: 'Play' }).click();
    const dock = client.getByRole('group', { name: 'Host recording playback' });
    const player = dock.locator('audio');
    await expect.poll(() => player.evaluate((element: HTMLAudioElement) => element.duration)).toBeGreaterThan(0.1);
    const [remote] = await Promise.all([client.waitForEvent('download'), row.getByRole('button', { name: 'Download' }).click()]);
    expect(await readFile((await remote.path())!)).toEqual(wav);
    await expect(player).toHaveAttribute('src', /^blob:/);
    const playbackUrl = (await player.getAttribute('src'))!;
    await host.getByLabel('Role of Recording test client').selectOption({ label: 'Listener' });
    await expect(recordings).toHaveCount(0);
    await expect(dock).toBeHidden();
    await expect.poll(() => client.evaluate((url) => fetch(url).then(() => false, () => true), playbackUrl)).toBe(true);
    await expect(client.getByLabel('Connection')).toBeVisible();
  } finally { await Promise.all([hostContext.close(), clientContext.close()]); }
});
