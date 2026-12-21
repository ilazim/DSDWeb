// SPDX-License-Identifier: GPL-3.0-or-later
import { Account } from './account-panel';
import { defaultAdapter } from './account-sync';
import { BrandMark } from './brand-mark';
import { RemotePage } from './remote-page';
import { useRemote } from './remote-client';
import { ThemePicker, useTheme } from './theme';
import './mobile-remote.css';

export function MobileRemote() {
  const { theme, setTheme, applyRemote } = useTheme();
  const role = useRemote((state) => state.phase === 'connected' ? state.role?.name : undefined);

  return <div className="mobile-remote">
    <header className="topbar">
      <h1 className="wordmark"><BrandMark />DSDWEB</h1>
      <span className="mobile-mode" aria-label="App mode">Remote client</span>
      <ThemePicker theme={theme} onChange={setTheme} />
    </header>
    <main className="mobile-content" aria-label="Remote client">
      <RemotePage mobile />
    </main>
    <footer className="statusbar">
      <span><i className={role ? 'lamp ok' : 'lamp'} aria-hidden="true" /><b>{role ?? 'Disconnected'}</b></span>
      {defaultAdapter && <span className="end"><Account adapter={defaultAdapter} theme={theme} applyTheme={applyRemote} /></span>}
    </footer>
  </div>;
}
