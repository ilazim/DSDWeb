// SPDX-License-Identifier: GPL-3.0-or-later
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';

const engineDir = new URL('../../packages/engine/dist/browser/', import.meta.url);

export default {
  optimizeDeps: { noDiscovery: true },
  server: {
    watch: null,
    ws: false,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  plugins: [{
    name: 'serve-emscripten-artifacts-as-built',
    configureServer(server) {
      // Emscripten uses its own module URL to launch pthreads and find the wasm.
      server.middlewares.use('/packages/engine/dist/browser', (req, res, next) => {
        const path = req.url?.split('?')[0];
        if (path !== '/dsd-neo.mjs' && path !== '/dsd-neo.wasm') return next();
        const stream = createReadStream(fileURLToPath(new URL(path.slice(1), engineDir)));
        stream.on('open', () => {
          for (const [name, value] of Object.entries(server.config.server.headers)) res.setHeader(name, value);
          res.setHeader('Content-Type', path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
          stream.pipe(res);
        });
        stream.on('error', () => res.writeHead(404).end());
      });
    },
  }],
};
