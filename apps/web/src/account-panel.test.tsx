// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import type { AccountAdapter, AccountSession, SchedulerEnv } from '@dsdweb/sync';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Account } from './account-panel';
import type { AccountOps } from './account-sync';

vi.mock('./lists-store', () => ({ refreshLists: vi.fn(async () => {}) }));

const user: AccountSession = { userId: '70ff0c67-aa49-4df3-a257-7ecc878ed082', email: 'a@example.test' };
let listener: (session?: AccountSession) => void = () => {};
let current: AccountSession | undefined;
const adapter: AccountAdapter = {
  session: async () => current,
  onChange: (next) => { listener = next; return () => {}; },
  sendLink: vi.fn(async () => {}),
  verifyCode: vi.fn(async () => { current = user; listener(user); }),
  signOut: vi.fn(async () => { current = undefined; }),
  deleteAccount: vi.fn(async () => { current = undefined; }),
  remote: () => { throw new Error('unused'); },
};
const ops: AccountOps = { adopt: vi.fn(async () => {}), run: vi.fn(async () => {}), clearLocal: vi.fn(async () => {}), forget: vi.fn() };
const env: SchedulerEnv = {
  online: () => true, withLock: async (_n, _w, job) => { await job(); return true; },
  setInterval: () => () => {}, onWake: () => () => {},
};
const props = { theme: 'system' as const, applyTheme: vi.fn(), ops, env };

beforeEach(() => {
  localStorage.clear(); current = undefined; vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
});
afterEach(cleanup);

it('shows local storage and no sign-in without a configured account', () => {
  render(<Account {...props} />);
  expect(screen.getByRole('button', { name: /Local storage · Not signed in/ })).toBeTruthy();
});

it('signs in with an emailed code, asks about local data, then syncs', async () => {
  render(<Account {...props} adapter={adapter} />);
  fireEvent.click(screen.getByRole('button', { name: /Not signed in/ }));
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@example.test' } });
  fireEvent.click(screen.getByText('Send sign-in link'));
  await screen.findByLabelText('Code');
  expect(adapter.sendLink).toHaveBeenCalledWith('a@example.test');
  fireEvent.change(screen.getByLabelText('Code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByText('Verify code'));
  await screen.findByText('Keep local');
  expect(ops.run).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Merge local data'));
  await waitFor(() => expect(ops.run).toHaveBeenCalledTimes(1));
  expect(ops.adopt).toHaveBeenCalledWith(user.userId);
  expect(screen.getAllByText('a@example.test').length).toBeGreaterThan(0);
  await screen.findByText(/UTC$/);
});

it('keeps data local when asked, never syncing, and signs out', async () => {
  current = user;
  render(<Account {...props} adapter={adapter} />);
  fireEvent.click(await screen.findByRole('button', { name: /a@example.test/ }));
  fireEvent.click(await screen.findByText('Keep local'));
  await screen.findByText('Off (local only)');
  expect(ops.adopt).not.toHaveBeenCalled();
  expect(ops.run).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Sign out'));
  await waitFor(() => expect(screen.getByRole('button', { name: /Not signed in/ })).toBeTruthy());
  expect(adapter.signOut).toHaveBeenCalled();
});

it('shows a sync failure and offers Sync now', async () => {
  current = user;
  localStorage.setItem(`dsdweb.account.${user.userId}`, 'sync');
  vi.mocked(ops.run).mockRejectedValueOnce(new Error('Network down'));
  render(<Account {...props} adapter={adapter} />);
  expect((await screen.findAllByText('Network down')).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByText('Sync now'));
  await waitFor(() => expect(ops.run).toHaveBeenCalledTimes(2));
});

it('deletes the account only after the confirmation word is typed, keeping local data by default', async () => {
  current = user;
  localStorage.setItem(`dsdweb.account.${user.userId}`, 'sync');
  render(<Account {...props} adapter={adapter} />);
  fireEvent.click(await screen.findByRole('button', { name: /a@example.test/ }));
  fireEvent.click(await screen.findByText('Delete account and synced data'));
  const confirm = screen.getByText('Delete account') as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(/Type DELETE/), { target: { value: 'delete me' } });
  expect(confirm.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(/Type DELETE/), { target: { value: 'DELETE' } });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.getByRole('button', { name: /Not signed in/ })).toBeTruthy());
  expect(adapter.deleteAccount).toHaveBeenCalledTimes(1);
  expect(ops.forget).toHaveBeenCalledWith(user.userId);
  expect(ops.clearLocal).not.toHaveBeenCalled();
});

it('clears this device too when asked, and shows a failed deletion', async () => {
  current = user;
  localStorage.setItem(`dsdweb.account.${user.userId}`, 'local');
  render(<Account {...props} adapter={adapter} />);
  fireEvent.click(await screen.findByRole('button', { name: /a@example.test/ }));
  fireEvent.click(await screen.findByText('Delete account and synced data'));
  fireEvent.change(screen.getByLabelText(/Type DELETE/), { target: { value: 'DELETE' } });
  vi.mocked(adapter.deleteAccount).mockRejectedValueOnce(new Error('Network down'));
  fireEvent.click(screen.getByText('Delete account'));
  await screen.findByText('Network down');
  expect(ops.clearLocal).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText(/Also clear data/));
  fireEvent.click(screen.getByText('Delete account'));
  await waitFor(() => expect(ops.clearLocal).toHaveBeenCalledWith(user.userId));
});

it('shows why a sign-in email was refused', async () => {
  vi.mocked(adapter.sendLink).mockRejectedValueOnce(new Error('Too many sign-in emails were requested. Wait a few minutes before trying again.'));
  render(<Account {...props} adapter={adapter} />);
  fireEvent.click(screen.getByRole('button', { name: /Not signed in/ }));
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@example.test' } });
  fireEvent.click(screen.getByText('Send sign-in link'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/Too many sign-in emails/);
  expect(screen.queryByLabelText('Code')).toBeNull();
});
