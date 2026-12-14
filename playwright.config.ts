// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from '@playwright/test';

const port = 8791;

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
  webServer: {
    command: `node spikes/server.mjs ${port}`,
    url: `http://127.0.0.1:${port}/tests/e2e/decoder.html`,
  },
});
