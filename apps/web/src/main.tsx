// SPDX-License-Identifier: GPL-3.0-or-later
import { createRoot } from 'react-dom/client';
import './styles.css';

// `__E2E__` is replaced by a literal at build time, so the whole line and the hook module vanish from the production bundle.
if (typeof __E2E__ !== 'undefined' && __E2E__) void import('./e2e-hooks');

function remoteOnly(): boolean {
  if (new URLSearchParams(location.search).get('remote') === '1') return true;
  const { userAgent, maxTouchPoints } = navigator;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)
    || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

const root = createRoot(document.getElementById('root')!);
async function mount() {
  if (remoteOnly()) {
    document.documentElement.dataset.layout = 'mobile-remote';
    const { MobileRemote } = await import('./mobile-remote');
    root.render(<MobileRemote />);
  } else {
    const { App } = await import('./app');
    root.render(<App />);
  }
}

void mount().catch((error: unknown) => {
  console.error('DSDWeb could not start', error);
  root.render(<p className="alert" role="alert">Could not load DSDWeb. Reload this page to try again.</p>);
});
