// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from '@playwright/test';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Playwright's default failure snapshot can contain the invite or private input fields.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

const localCert = process.env.DSDWEB_PREVIEW_TEST_MODE === 'isolated' && process.env.DSDWEB_PREVIEW_LOCAL_CERT;
const args = localCert ? [
  '--host-resolver-rules=MAP stun.cloudflare.com ~NOTFOUND',
  `--ignore-certificate-errors-spki-list=${createHash('sha256').update(new X509Certificate(readFileSync(localCert))
    .publicKey.export({ type: 'spki', format: 'der' })).digest('base64')}`,
] : [];

export default defineConfig({
  testDir: 'tests/preview',
  outputDir: 'build/test-results/preview-acceptance',
  workers: 1,
  timeout: 180_000,
  globalTimeout: 240_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  preserveOutput: 'never',
  use: {
    browserName: 'chromium',
    channel: process.platform === 'win32' ? 'chrome' : 'chromium',
    headless: true,
    actionTimeout: 12_000,
    navigationTimeout: 15_000,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    launchOptions: { args },
  },
});
