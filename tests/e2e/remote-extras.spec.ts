// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openApp, pair } from './remote-helpers';

const fixtures = resolve('third_party/dsd-neo/tests/fixtures/iq');
const receiverIdentity = (panel: Locator) => panel.getByLabel('Receiver identity').locator('dd').innerText();

async function prepareReplay(panel: Locator, fixture: string, mode: string) {
  await panel.getByLabel('Input source').selectOption('iq');
  await panel.getByLabel('I/Q sidecar').setInputFiles(join(fixtures, `${fixture}.iq.json`));
  await panel.getByLabel('I/Q data').setInputFiles(join(fixtures, `${fixture}.iq`));
  await panel.getByLabel('Decode mode').selectOption(mode);
}

async function observeAudio(page: Page) {
  await page.getByLabel('Connection').click();
  const enable = page.getByRole('button', { name: 'Enable audio' });
  if (await enable.isVisible()) await enable.click();
  return page.evaluateHandle(() => {
    const debug = (window as unknown as { dsdwebRemote: { level(): number } }).dsdwebRemote;
    const audio = document.querySelector('[aria-label="Audio status"]')!;
    const samples: { at: number; rms: number; audible: string }[] = [];
    const timer = setInterval(() => samples.push({ at: Date.now(), rms: debug.level(), audible: audio.querySelector('dd')?.textContent ?? '' }), 35);
    return { samples, stop: () => clearInterval(timer) };
  });
}

test('the dashboard and Wake Lock follow sharing; two clients hear only their chosen receiver, with a 5 s listener delay', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const url = String(info.config.metadata.previewURL);
  const [host, delayed, direct] = await Promise.all([openApp(browser, url), openApp(browser, url, true), openApp(browser, url, true)]);
  try {
    const h = host.page;
    await h.evaluate(() => {
      let requests = 0;
      let current: (EventTarget & { released: boolean; release(): Promise<void> }) | undefined;
      Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { async request() {
        requests++;
        const lock = Object.assign(new EventTarget(), { released: false, async release() { lock.released = true; lock.dispatchEvent(new Event('release')); } });
        current = lock;
        return lock;
      } } });
      Object.assign(window, { wakeTest: { count: () => requests, release: () => current?.release() } });
    });
    await h.getByRole('tab', { name: 'Share' }).click();
    const hostHealth = h.getByLabel('Host health');
    await expect(hostHealth).toContainText('Off');
    await h.getByLabel('Share this receiver').check();
    await expect(hostHealth).toContainText('Held');
    await h.evaluate(() => (window as unknown as { wakeTest: { release(): Promise<void> } }).wakeTest.release());
    await expect(hostHealth).toContainText('Released');
    await h.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(hostHealth).toContainText('Held');
    expect(await h.evaluate(() => (window as unknown as { wakeTest: { count(): number } }).wakeTest.count())).toBe(2);

    await h.getByRole('button', { name: 'Add receiver' }).click();
    const second = h.getByRole('region', { name: 'Receiver 2', exact: true });
    const secondId = await receiverIdentity(second);
    await prepareReplay(second, 'dmr_voice_synth', 'dmr');
    await h.getByRole('button', { name: 'Copy Owner' }).click();
    const editor = h.getByRole('form', { name: 'Role editor' });
    await editor.getByLabel('Role name').fill('Delayed');
    await editor.getByLabel('Listener delay').fill('5');
    await editor.getByRole('button', { name: 'Save role' }).click();
    await pair(h, delayed.page, 'Delayed', 'Delayed client');
    await pair(h, direct.page, 'Owner', 'Direct client');
    await direct.page.getByLabel('Select receiver').selectOption({ label: 'Receiver 2' });
    await expect(direct.page.getByLabel('Select receiver')).toHaveValue(secondId);
    await expect(direct.page.getByLabel('Receiver health')).toContainText('Receiver 2 · Down');
    await expect(delayed.page.getByLabel('Select receiver')).toHaveValue('main');
    const delayedAudio = await observeAudio(delayed.page);
    const directAudio = await observeAudio(direct.page);

    const monitor = h.getByRole('tabpanel', { name: 'Monitor' });
    await h.getByRole('tab', { name: 'Monitor' }).click();
    await prepareReplay(monitor, 'p25p1_c4fm_vc', 'p25-phase1');
    await monitor.getByRole('button', { name: 'Start decode' }).click();
    await expect(delayed.page.getByLabel('Receiver health')).toContainText('Main receiver · Up');
    await expect(delayed.page.getByRole('row', { name: 'Slot 1 call' })).toContainText('TG 1');
    const liveAt = Date.now();
    await h.getByRole('tab', { name: 'Share' }).click();
    const secondStart = Date.now();
    await second.getByRole('button', { name: 'Start decode' }).click();
    await expect(direct.page.getByLabel('Receiver health')).toContainText('Receiver 2 · Up');
    await h.getByRole('tab', { name: 'Monitor' }).click();
    await expect(direct.page.getByLabel('Receiver health')).toContainText('Receiver 2 · Up');
    await h.getByRole('tab', { name: 'Share' }).click();
    expect(await receiverIdentity(second)).toBe(secondId);
    await expect(second.getByLabel('Input source')).toHaveValue('iq');
    await expect(direct.page.getByLabel('Select receiver')).toHaveValue(secondId);
    await expect(direct.page.getByRole('table', { name: 'Calls' })).toContainText('TG 100');
    await expect.poll(() => directAudio.evaluate(({ samples }) => samples.some(({ rms, audible }) => rms > 0.005 && /\b100\b/.test(audible)))).toBe(true);
    await expect.poll(() => delayedAudio.evaluate(({ samples }) => samples.some(({ rms, audible }) => rms > 0.01 && /\b1\b/.test(audible)))).toBe(true);

    const shots = process.env.DSDWEB_EXTRAS_SHOT_DIR;
    if (shots && info.project.name === 'chromium') {
      mkdirSync(shots, { recursive: true });
      await delayed.page.screenshot({ path: join(shots, 'client-dark-1280.png') });
      await h.getByRole('heading', { name: 'Host dashboard' }).scrollIntoViewIfNeeded();
      await h.screenshot({ path: join(shots, 'dashboard-dark-1280.png') });
    }
    const [first, secondAudio] = await Promise.all([delayedAudio, directAudio].map((capture) => capture.evaluate(({ samples, stop }) => { stop(); return samples; })));
    for (const [predicate, name] of [[(sample: typeof first[number]) => sample.rms > 0.01, 'audio'], [(sample: typeof first[number]) => /\b1\b/.test(sample.audible), 'label']] as const) {
      const at = first.find(predicate)?.at ?? 0;
      expect(at - liveAt, name).toBeGreaterThan(4100);
      expect(at - liveAt, name).toBeLessThan(6500);
    }
    expect(first.some(({ audible }) => /\b100\b/.test(audible))).toBe(false);
    expect(secondAudio.some(({ audible }) => /\b1\b/.test(audible))).toBe(false);
    expect(secondAudio.filter(({ at }) => at < secondStart).every(({ rms }) => rms < 0.005)).toBe(true);
    await expect(delayed.page.getByLabel('Receiver health')).toContainText('Main receiver · Down');
    await expect(delayed.page.getByLabel('Receiver health')).not.toContainText('Last decode—');
    await h.getByLabel('Share this receiver').uncheck();
    await expect(hostHealth).toContainText('Off');
  } finally {
    await Promise.all([host, delayed, direct].map(({ context }) => context.close()));
  }
});

test('a saved receiver restriction does not grant the replacement that reuses its display label', async ({ browser }, info) => {
  const url = String(info.config.metadata.previewURL);
  const [host, client] = await Promise.all([openApp(browser, url), openApp(browser, url)]);
  try {
    const h = host.page;
    await h.getByRole('tab', { name: 'Share' }).click();
    await h.getByRole('button', { name: 'Add receiver' }).click();
    const second = h.getByRole('region', { name: 'Receiver 2', exact: true });
    const oldId = await receiverIdentity(second);
    await h.getByRole('button', { name: 'Copy Owner' }).click();
    const editor = h.getByRole('form', { name: 'Role editor' });
    await editor.getByLabel('Role name').fill('Restricted');
    await editor.getByRole('checkbox', { name: 'Restrict receiver selection' }).check();
    await editor.getByRole('checkbox', { name: `Receiver 2 (${oldId})` }).check();
    await editor.getByRole('button', { name: 'Save role' }).click();

    await pair(h, client.page, 'Restricted', 'Restricted client');
    const picker = client.page.getByLabel('Select receiver');
    await picker.selectOption(oldId);
    await expect(client.page.getByLabel('Receiver health')).toContainText('Receiver 2 · Down');
    await second.getByRole('button', { name: 'Remove receiver' }).click();
    await expect(client.page.getByLabel('Receiver health')).toContainText('Main receiver · Down');
    await h.getByRole('button', { name: 'Add receiver' }).click();
    const newId = await receiverIdentity(second);
    expect(newId).not.toBe(oldId);

    await h.getByRole('button', { name: 'Edit Restricted' }).click();
    await expect(editor.getByRole('checkbox', { name: `Unavailable receiver (${oldId})` })).toBeChecked();
    const replacement = editor.getByRole('checkbox', { name: `Receiver 2 (${newId})` });
    await expect(replacement).not.toBeChecked();
    await expect(picker).toHaveCount(0);
    await replacement.check();
    await editor.getByRole('button', { name: 'Save role' }).click();
    await expect(picker.getByRole('option', { name: 'Receiver 2' })).toHaveAttribute('value', newId);
  } finally {
    await Promise.all([host.context.close(), client.context.close()]);
  }
});
