// SPDX-License-Identifier: GPL-3.0-or-later
import type { Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Feed the fake USB runtime into the production app's radio worker entry point. */
export async function mockRadioWorker(page: Page) {
  const resolveWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const { build } = await import(new URL('./dist/node/index.js', pathToFileURL(resolveWeb.resolve('vite/package.json'))).href);
  const bundle = await build({ configFile: false, logLevel: 'error', build: {
    write: false, lib: { entry: resolve('tests/e2e/fake-radio.worker.ts'), formats: ['es'] },
  } });
  const { code } = bundle[0].output.find((chunk: { type: string }) => chunk.type === 'chunk');
  await page.route(/\/assets\/rtl\.worker-[^/]+\.js$/, (route) => route.fulfill({
    headers: { 'Cross-Origin-Embedder-Policy': 'require-corp' },
    contentType: 'text/javascript', body: code,
  }));
}
