// SPDX-License-Identifier: GPL-3.0-or-later
import { createSyncScheduler, type AccountAdapter, type AccountSession, type SchedulerEnv, type SyncState } from '@dsdweb/sync';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { accountOps, loadLastSync, loadMode, saveLastSync, saveMode, type AccountOps, type SyncMode } from './account-sync';
import { setListScope } from './trunking-lists';
import { refreshLists } from './lists-store';
import { Head, Readout } from './ui';
import type { Theme } from './theme';

export interface AccountProps {
  adapter?: AccountAdapter;
  ops?: AccountOps;
  env?: SchedulerEnv;
  intervalMs?: number;
  theme: Theme;
  applyTheme: (theme: Theme, at: number) => void;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
export const formatTime = (at?: number) => at ? new Date(at).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : 'Never';

export function Account({ adapter, ops = accountOps, env, intervalMs, theme, applyTheme }: AccountProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [session, setSession] = useState<AccountSession>();
  const [mode, setMode] = useState<SyncMode>();
  const [sync, setSync] = useState<SyncState>({ status: 'idle' });
  const [sync_, setScheduler] = useState<ReturnType<typeof createSyncScheduler>>();
  const latest = useRef({ theme, applyTheme });
  latest.current = { theme, applyTheme };

  useEffect(() => {
    if (!adapter) return;
    let live = true;
    const update = (next?: AccountSession) => { if (live) { setSession(next); setMode(next && loadMode(next.userId)); } };
    void adapter.session().then(update, () => {});
    const off = adapter.onChange(update);
    return () => { live = false; off(); };
  }, [adapter]);

  const userId = session?.userId;
  const syncing = adapter && session && mode === 'sync';
  useEffect(() => {
    if (!adapter || !session || !userId || mode !== 'sync') {
      setListScope('local');
      void refreshLists().catch(() => {});
      return;
    }
    setListScope(userId);
    const scheduler = createSyncScheduler({
      run: async () => {
        await ops.run(session, adapter, latest.current.theme, (next, at) => latest.current.applyTheme(next, at));
        await refreshLists();
      },
      env, intervalMs, lastSyncAt: loadLastSync(userId),
    });
    const off = scheduler.subscribe((state) => { setSync(state); if (state.lastSyncAt) saveLastSync(userId, state.lastSyncAt); });
    setScheduler(scheduler);
    scheduler.start();
    return () => { off(); scheduler.stop(); setScheduler(undefined); setListScope('local'); };
    // The session object changes on token refresh; the account and mode are what matter.
  }, [adapter, userId, mode, ops, env, intervalMs]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = useCallback(async (next: SyncMode) => {
    if (!userId) return;
    if (next === 'sync') await ops.adopt(userId);
    saveMode(userId, next);
    setMode(next);
  }, [ops, userId]);

  const label = !adapter || !session ? 'Local storage · Not signed in' : mode === 'sync' ? session.email : `Local storage · ${session.email}`;
  const tone = syncing && sync.status === 'error' ? 'fail' : undefined;

  return <>
    <button type="button" className="account" data-tone={tone} onClick={() => dialog.current?.showModal()} aria-haspopup="dialog">
      <span>{label}</span>{syncing && sync.status === 'syncing' && <b>Syncing</b>}
    </button>
    <dialog className="dialog" ref={dialog} aria-labelledby="account-title">
      <Head title="Account" id="account-title" />
      {!adapter ? <p className="muted">Accounts are not configured in this build. Data stays in this browser.</p>
        : !session ? <SignIn adapter={adapter} />
        : !mode ? <FirstSignIn email={session.email} onChoose={choose} />
        : <Signed session={session} mode={mode} state={sync} onSync={() => void sync_?.syncNow()} onMode={choose}
            onSignOut={async () => { await adapter.signOut(); setSession(undefined); setMode(undefined); setSync({ status: 'idle' }); }}
            onDelete={async (clearLocal) => {
              const id = session.userId;
              await adapter.deleteAccount();
              ops.forget(id);
              if (clearLocal) await ops.clearLocal(id);
              setSession(undefined); setMode(undefined); setSync({ status: 'idle' });
              await refreshLists().catch(() => {});
            }} />}
      <form method="dialog" className="btns single"><button className="btn" autoFocus>Close</button></form>
    </dialog>
  </>;
}

function SignIn({ adapter }: { adapter: AccountAdapter }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      if (sent) await adapter.verifyCode(email, code.trim());
      else { await adapter.sendLink(email.trim()); setSent(true); }
    } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
  }
  return (
    <form onSubmit={submit}>
      <p className="muted">An account adds backup and sync. The app works without one.</p>
      <label className="kv"><span>Email</span>
        <input type="text" inputMode="email" autoComplete="email" value={email} disabled={sent} onChange={(event) => setEmail(event.target.value)} /></label>
      {sent && <>
        <p className="muted">A sign-in email was sent. Open the link in this browser, or enter the code from the message.</p>
        <label className="kv"><span>Code</span>
          <input type="text" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value)} /></label>
      </>}
      {error && <p className="alert" role="alert">{error}</p>}
      <div className="btns single">
        <button className="btn go" type="submit" disabled={busy || !email.trim() || (sent && !code.trim())}>{sent ? 'Verify code' : 'Send sign-in link'}</button>
      </div>
      {sent && <div className="btns single"><button className="btn" type="button" onClick={() => { setSent(false); setCode(''); }}>Use another email</button></div>}
    </form>
  );
}

function FirstSignIn({ email, onChoose }: { email: string; onChoose: (mode: SyncMode) => Promise<void> }) {
  const [error, setError] = useState('');
  const pick = (mode: SyncMode) => onChoose(mode).catch((failure) => setError(errorText(failure)));
  return <>
    <p className="muted">Signed in as {email}. Choose what happens to the data in this browser.</p>
    <div className="btns">
      <button type="button" className="btn go" onClick={() => void pick('sync')}>Merge local data</button>
      <button type="button" className="btn" onClick={() => void pick('local')}>Keep local</button>
    </div>
    <p className="muted">Merging copies lists and settings into the account and keeps syncing them. Recordings and device keys are never uploaded.</p>
    {error && <p className="alert" role="alert">{error}</p>}
  </>;
}

const confirmWord = 'DELETE';

function DeleteAccount({ email, onDelete }: { email: string; onDelete: (clearLocal: boolean) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [clearLocal, setClearLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!open) return <div className="btns single"><button type="button" className="btn" onClick={() => setOpen(true)}>Delete account and synced data</button></div>;
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError('');
    try { await onDelete(clearLocal); } catch (failure) { setError(errorText(failure)); setBusy(false); }
  }
  return (
    <form onSubmit={submit}>
      <p className="alert" role="alert">This permanently deletes {email} and everything synced to it. It cannot be undone. Data on this device stays unless you also clear it.</p>
      <label className="kv"><span>Type {confirmWord} to confirm</span>
        <input type="text" autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} /></label>
      <label className="kv"><span>Also clear data on this device</span>
        <input type="checkbox" checked={clearLocal} onChange={(event) => setClearLocal(event.target.checked)} /></label>
      {error && <p className="alert" role="alert">{error}</p>}
      <div className="btns">
        <button className="btn go" type="submit" disabled={busy || typed.trim() !== confirmWord}>Delete account</button>
        <button className="btn" type="button" disabled={busy} onClick={() => { setOpen(false); setTyped(''); setError(''); }}>Cancel</button>
      </div>
    </form>
  );
}

function Signed({ session, mode, state, onSync, onMode, onSignOut, onDelete }: {
  session: AccountSession; mode: SyncMode; state: SyncState; onSync: () => void;
  onMode: (mode: SyncMode) => Promise<void>; onSignOut: () => Promise<void>; onDelete: (clearLocal: boolean) => Promise<void>;
}) {
  const [error, setError] = useState('');
  const act = (job: Promise<void>) => job.catch((failure) => setError(errorText(failure)));
  return <>
    <Readout items={[
      ['Account', session.email],
      ['Sync', mode === 'sync' ? (state.status === 'syncing' ? 'Syncing' : 'On') : 'Off (local only)'],
      ['Last sync', formatTime(state.lastSyncAt)],
    ]} />
    {(state.error || error) && <p className="alert" role="alert">{state.error || error}</p>}
    <div className="btns">
      {mode === 'sync'
        ? <button type="button" className="btn go" disabled={state.status === 'syncing'} onClick={onSync}>Sync now</button>
        : <button type="button" className="btn go" onClick={() => void act(onMode('sync'))}>Merge and sync</button>}
      <button type="button" className="btn" onClick={() => void act(onSignOut())}>Sign out</button>
    </div>
    <DeleteAccount email={session.email} onDelete={onDelete} />
  </>;
}
