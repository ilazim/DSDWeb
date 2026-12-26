// SPDX-License-Identifier: GPL-3.0-or-later
import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { docsSite } from './docs-site/build.mjs';

const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  define: { __E2E__: JSON.stringify(process.env.DSDWEB_E2E === '1') },
  plugins: [react(), tailwind(), docsSite(process.env.DSDWEB_PUBLIC_INDEXING === 'on'), viteStaticCopy({
    targets: [
      ...['@dsdweb/engine/browser', '@dsdweb/engine/browser/wasm',
        '@dsdweb/engine/browser/voice', '@dsdweb/engine/browser/voice/wasm'].map((artifact) => ({
        src: normalizePath(fileURLToPath(import.meta.resolve(artifact))),
        dest: 'engine',
        rename: { stripBase: true as const },
      })),
      ...['qrcode-generator-MIT.txt', 'Apache-2.0.txt', 'xlsx-format-NOTICE.txt'].map((file) => ({
        src: normalizePath(fileURLToPath(new URL(`../../LICENSES/${file}`, import.meta.url))),
        dest: 'licenses', rename: { stripBase: true as const },
      })),
    ],
  })],
  server: { headers },
  preview: { headers },
});
