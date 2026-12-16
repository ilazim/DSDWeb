// SPDX-License-Identifier: GPL-3.0-or-later
// Test hooks for the Playwright suite. This module is imported only behind the compile-time `__E2E__` flag, which is true only
// for the build that `playwright.config.ts` makes (DSDWEB_E2E=1). The production bundle never contains it (CI greps for it).
import { syncClient } from './account-sync';
import { requestLock, sendCommand, testProbes } from './remote-client';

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
      /** Password sign-in for the live internet test (no email is sent). The app's own session handling takes over from there. */
      signIn: async (email: string, password: string) => {
        if (!syncClient) return { ok: false, error: 'accounts are not configured in this build' };
        const { data, error } = await syncClient.auth.signInWithPassword({ email, password });
        return error ? { ok: false, error: error.code ?? 'sign-in failed' } : { ok: true, userId: data.user.id };
      },
      /** Uses the host's existing account session; the database still enforces owner-only deletion. */
      deleteTestReceiver: async (name: string, ownerId: string) => {
        if (!syncClient || !/^e2e-internet-[\da-f-]{36}$/.test(name)) throw new Error('Invalid test receiver.');
        const { data, error } = await syncClient.from('remote_servers').delete()
          .eq('owner_id', ownerId).eq('name', name).select('id');
        if (error) throw new Error(`Test receiver cleanup failed (${error.code}).`);
        return data.length;
      },
    },
  });
}

install();
