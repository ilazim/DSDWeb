// SPDX-License-Identifier: GPL-3.0-or-later
import { createRoot } from 'react-dom/client';
import { App } from './app';
import './styles.css';

// `__E2E__` is replaced by a literal at build time, so the whole line and the hook module vanish from the production bundle.
if (typeof __E2E__ !== 'undefined' && __E2E__) void import('./e2e-hooks');

createRoot(document.getElementById('root')!).render(<App />);
