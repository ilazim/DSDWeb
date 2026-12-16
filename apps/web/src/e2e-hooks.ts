// SPDX-License-Identifier: GPL-3.0-or-later
// Test hooks for the Playwright suite. This module is imported only behind the compile-time `__E2E__` flag, which is true only
// for the build that `playwright.config.ts` makes (DSDWEB_E2E=1). The production bundle never contains it (CI greps for it).
import { openIdentity } from '@dsdweb/remote';
import { requestLock, sendCommand, testProbes } from './remote-client';
import { localHost } from './remote-internet';

type Failure = { code?: string };
const refused = (error: Failure) => ({ ok: false, code: error.code });

/** Local pages only: even in the e2e build the hooks stay off a page that is served from anywhere else. */
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);

function install() {
  if (!local) return;
  try { if (localStorage.getItem('dsdweb.remote.debug') !== '1') return; } catch { return; }
  Object.assign(window, {
    dsdwebRemote: {
      ...testProbes,
      lock: (action: 'request' | 'release' | 'takeover') => requestLock(action).then((status) => ({ ok: true, status }), refused),
      request: (command: string, params?: Record<string, unknown>) => sendCommand(command, params).then((result) => ({ ok: true, result }), refused),
      /** Uses this browser's existing host credential; the database checks ownership again. */
      deleteTestReceiver: async (name: string) => {
        if (!/^e2e-internet-[\da-f-]{36}$/.test(name)) throw new Error('Invalid test receiver.');
        const host = await localHost((await openIdentity('host')).publicKey);
        const receiver = await host?.receiver();
        return host && receiver?.name === name ? host.remove(receiver.id) : false;
      },
    },
  });
}

install();
