// SPDX-License-Identifier: GPL-3.0-or-later
import { createRoot } from 'react-dom/client';

function App() {
  return (
    <main>
      <h1>DSDWeb</h1>
      <p>A browser-based digital voice decoder powered by dsd-neo and WebAssembly.</p>
      <p><code>crossOriginIsolated</code>: <output>{String(globalThis.crossOriginIsolated)}</output></p>
      <p>Cross-origin isolation enables the decoder’s WebAssembly threads.</p>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
