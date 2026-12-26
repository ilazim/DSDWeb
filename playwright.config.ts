// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';

const port = Number(process.env.DSDWEB_TEST_PORT ?? 8791);
const previewPort = port + 1;
const previewURL = `http://127.0.0.1:${previewPort}`;
const { SUPABASE_TEST_URL, SUPABASE_TEST_KEY } = process.env;
const liveHosted = process.env.DSDWEB_TEST_HOSTED === '1' && SUPABASE_TEST_URL && SUPABASE_TEST_KEY;
const captureArgs = [
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  `--use-file-for-fake-audio-capture=${resolve('build/test-results/wav/p25p1_c4fm_vc.wav')}`,
  ...(!liveHosted ? ['--host-resolver-rules=MAP stun.cloudflare.com ~NOTFOUND, MAP relay.example.test ~NOTFOUND'] : []),
];

export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './tests/e2e/make-wavs.mjs',
  workers: 1,
  timeout: 60_000,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'retain-on-failure', launchOptions: { args: captureArgs } },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium', channel: process.platform === 'win32' ? 'chrome' : 'chromium' } },
    { name: 'edge', use: { browserName: 'chromium', channel: 'msedge' } },
  ],
  metadata: { previewURL },
  webServer: [{
    command: `corepack pnpm --filter @dsdweb/web exec vite ../.. --config ../../tests/e2e/vite.config.mjs --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/tests/e2e/decoder.html`,
  }, {
    // The suite runs against its own build (apps/web/out/e2e) with the test hooks compiled in. `pnpm build` never has them.
    command: `corepack pnpm --filter @dsdweb/web exec vite build --outDir out/e2e --emptyOutDir && corepack pnpm --filter @dsdweb/web exec vite preview --outDir out/e2e --host 127.0.0.1 --port ${previewPort} --strictPort`,
    url: previewURL,
    timeout: 240_000,
    env: {
      DSDWEB_E2E: '1',
      VITE_DSDWEB_RELAY: 'off',
      ...(liveHosted ? {
        VITE_SUPABASE_URL: SUPABASE_TEST_URL,
        VITE_SUPABASE_ANON_KEY: SUPABASE_TEST_KEY,
      } : {
        VITE_DSDWEB_UNIFIED_INVITES: 'on',
        VITE_DSDWEB_PUBLIC_APP_URL: 'https://dsdweb-app.test/',
        VITE_SUPABASE_URL: 'https://dsdweb-rpc.test',
        VITE_SUPABASE_ANON_KEY: 'sb_publishable_local_e2e',
        VITE_DSDWEB_INTERNET: 'on',
        VITE_DSDWEB_ACCOUNTS: 'off',
      }),
    },
  }],
});
