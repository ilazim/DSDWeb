// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const word = 'a753bc945de5e0f1';
const decimalKey = '48713912656';
const secrets = [word, word.toUpperCase(), decimalKey];

async function addProfile(page: Page, name: string, kind: string, rows: string[][]) {
  await page.getByLabel('Profile name').fill(name);
  await page.getByLabel('Key kind').selectOption(kind);
  for (const [index, cells] of rows.entries()) {
    if (index) await page.getByRole('button', { name: 'Add row' }).click();
    for (const [column, cell] of cells.entries()) {
      const input = page.getByRole('table', { name: 'Key rows' }).locator('tbody tr').nth(index).locator('input').nth(column);
      await input.fill(cell);
    }
  }
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row', { name })).toBeVisible();
}

// Reads every IndexedDB store of the origin; buffers are exposed as hex, base64 and Latin-1 text.
const dumpStorage = (page: Page) => page.evaluate(async () => {
  const bytesOf = (value: unknown) => value instanceof ArrayBuffer ? new Uint8Array(value) : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : undefined;
  const text = (bytes: Uint8Array) => `${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}|${btoa(String.fromCharCode(...bytes))}|${String.fromCharCode(...bytes)}`;
  const replacer = (_: string, value: unknown) => { const bytes = bytesOf(value); return bytes ? text(bytes) : value instanceof CryptoKey ? 'CryptoKey' : value; };
  const out: string[] = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const open = indexedDB.open(name!); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
    for (const store of Array.from(db.objectStoreNames)) {
      const all = await new Promise<unknown[]>((resolve, reject) => { const request = db.transaction(store).objectStore(store).getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      out.push(`${name}/${store}:${JSON.stringify(all, replacer)}`);
    }
    db.close();
  }
  return out.join('\n');
});

test('keyring and DMR talkgroup map stay on the device, round-trip through the key file and never leak', async ({ page }, info) => {
  const logs: string[] = [];
  page.on('console', (message) => logs.push(message.text()));
  page.on('pageerror', (error) => logs.push(error.message));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(String(info.config.metadata.previewURL));
  await page.getByRole('tab', { name: 'Keys' }).click();

  await page.getByLabel('Profile name').fill('Bad map');
  await page.getByLabel('Key kind').selectOption('dmr-talkgroup-map');
  await page.getByLabel('Talkgroup (dec) 1').fill('0');
  await page.getByLabel('Key ID (hex) 1').fill('01');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('alert')).toContainText('Row 1: Talkgroup');

  await page.getByLabel('Profile name').fill('');
  await addProfile(page, 'Site keyring', 'hex-keyring', [['C197', word, '0']]);
  await addProfile(page, 'Dec keyring', 'decimal-keyring', [['12', decimalKey]]);
  await addProfile(page, 'Site map', 'dmr-talkgroup-map', [['123', '02'], ['4567', '0C']]);
  await page.getByLabel('Key kind').selectOption('hex-keyring');
  await expect(page.getByLabel('Word 0 1')).toHaveAttribute('type', 'password');
  await expect(page.getByLabel('Key (dec) 1')).toHaveCount(0);
  await page.getByLabel('Use Site map').check();
  expect(await page.evaluate(() => document.body.textContent)).not.toMatch(new RegExp(secrets.join('|'), 'i'));

  const shots = process.env.DSDWEB_KEYS_SHOT;
  if (shots) {
    await page.screenshot({ path: `${shots}\\keys-tab.png` });
    for (const kind of ['vertex-keystreams', 'dmr-talkgroup-map']) {
      await page.getByLabel('Key kind').selectOption(kind);
      await page.screenshot({ path: `${shots}\\keys-${kind}.png` });
    }
  }

  await page.getByLabel('File passphrase').fill('correct horse');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export' }).click();
  const file = await readFile(await (await download).path(), 'utf8');
  for (const secret of secrets) expect(file).not.toContain(secret);

  for (const name of ['Site keyring', 'Dec keyring', 'Site map']) {
    await page.getByRole('button', { name: `Delete ${name}` }).click();
    await expect(page.getByRole('row', { name })).toHaveCount(0);
  }
  await page.getByLabel('Import key file').setInputFiles({ name: 'keys.json', mimeType: 'application/json', buffer: Buffer.from(file) });
  for (const name of ['Site keyring', 'Dec keyring', 'Site map']) await expect(page.getByRole('row', { name })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Site map' })).toContainText('dmr-talkgroup-map');

  const storage = await dumpStorage(page);
  for (const secret of secrets) {
    expect(storage).not.toContain(secret);
    expect(logs.join('\n')).not.toContain(secret);
    expect(page.url()).not.toContain(secret);
  }
  expect(storage).not.toContain('"keyId"');
});
