// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from '@playwright/test';

const port = Number(process.env.DSDWEB_TEST_PORT ?? 8791);
const previewPort = port + 1;
const previewURL = `http://127.0.0.1:${previewPort}`;

export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './tests/e2e/make-wavs.mjs',
  workers: 1,
  timeout: 60_000,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium', channel: process.platform === 'win32' ? 'chrome' : 'chromium' } },
    { name: 'edge', use: { browserName: 'chromium', channel: 'msedge' } },
  ],
  metadata: { previewURL },
  webServer: [{
    command: `corepack pnpm --filter @dsdweb/web exec vite ../.. --config ../../tests/e2e/vite.config.mjs --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/tests/e2e/decoder.html`,
  }, {
    command: `corepack pnpm --filter @dsdweb/web preview --host 127.0.0.1 --port ${previewPort} --strictPort`,
    url: previewURL,
  }],
});
