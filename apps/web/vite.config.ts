// SPDX-License-Identifier: GPL-3.0-or-later
import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [react(), tailwind(), viteStaticCopy({
    targets: ['@dsdweb/engine/browser', '@dsdweb/engine/browser/wasm',
      '@dsdweb/engine/browser/voice', '@dsdweb/engine/browser/voice/wasm'].map((artifact) => ({
      src: normalizePath(fileURLToPath(import.meta.resolve(artifact))),
      dest: 'engine',
      rename: { stripBase: true },
    })),
  })],
  server: { headers },
  preview: { headers },
});
