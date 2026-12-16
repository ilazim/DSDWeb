// SPDX-License-Identifier: GPL-3.0-or-later
import type { ApiTelemetry, SyncRow } from '@dsdweb/shared';
import { create } from 'zustand';
import { emptyHeard, hearCall, hearEvent, hearSystem, type HeardBook, type HearSession, type HeardResult } from './heard';

type HeardMessage = ApiTelemetry<'call' | 'event' | 'system'>;

interface HeardState {
  book: HeardBook;
  loaded: boolean;
}

/** Everything the decoder has heard, merged per system. Persisted in IndexedDB. */
export const useHeard = create<HeardState>(() => ({ book: emptyHeard(), loaded: false }));

const DB_NAME = 'dsdweb-heard';
const STORE = 'systems';
const session: HearSession = {};
let current: string | undefined;
let opening: Promise<IDBDatabase | undefined> | undefined;
const dirty = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;

function open(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(undefined);
  opening ??= new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE, { keyPath: 'key' }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
  });
  return opening;
}

async function flush() {
  flushTimer = undefined;
  const db = await open();
  if (!db) { dirty.clear(); return; }
  const book = useHeard.getState().book;
  const keys = [...dirty];
  dirty.clear();
  const tx = db.transaction(STORE, 'readwrite');
  for (const key of keys) {
    if (book[key]) tx.objectStore(STORE).put(book[key]);
    else tx.objectStore(STORE).delete(key);
  }
  await new Promise<void>((resolve) => { tx.oncomplete = () => resolve(); tx.onerror = () => resolve(); tx.onabort = () => resolve(); });
}

function schedule() {
  flushTimer ??= setTimeout(() => { void flush(); }, 250);
}

/** Start a new decode with an empty slot history, without touching saved data. */
export function resetHeardSession() {
  for (const key of Object.keys(session)) delete session[Number(key)];
  current = undefined;
}

/** Load the book saved by earlier visits. */
export async function loadHeard() {
  const db = await open();
  const stored: HeardBook = {};
  if (db) {
    const rows = await new Promise<unknown[]>((resolve) => {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve([]);
    });
    for (const row of rows) {
      const system = row as HeardBook[string];
      if (system?.key) stored[system.key] = system;
    }
  }
  useHeard.setState((state) => ({ book: { ...stored, ...state.book }, loaded: true }));
}

/** Empty the book and its local database. */
export async function clearHeard() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
  dirty.clear();
  for (const key of Object.keys(session)) delete session[Number(key)];
  current = undefined;
  useHeard.setState({ book: emptyHeard(), loaded: true });
  const db = await open();
  if (db) {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    await new Promise<void>((resolve) => { tx.oncomplete = () => resolve(); tx.onerror = () => resolve(); tx.onabort = () => resolve(); });
  }
}

function record(result: HeardResult | undefined) {
  if (!result?.keys.length) return;
  current = result.keys[result.keys.length - 1];
  useHeard.setState({ book: result.book });
  for (const key of result.keys) dirty.add(key);
  schedule();
}

/** Fold one telemetry line into the heard book. Called for every decoded message. */
export function hear(message: HeardMessage) {
  const { book } = useHeard.getState();
  const now = Date.now();
  if (message.type === 'system') record(hearSystem(book, message, now, current));
  else if (message.type === 'call') record(hearCall(book, message, now, session, current));
  else if (message.type === 'event') record(hearEvent(book, message.row, now, current));
}

/** A group list row for adding a heard talkgroup, in the decoder's CSV shape. */
export function heardTalkgroupRow(listId: string, position: number, talkgroup: { id: number; alias?: string }): SyncRow<'talkgroup_rows'> {
  let name = '';
  for (const character of talkgroup.alias?.trim() || `TG ${talkgroup.id}`) {
    if (new TextEncoder().encode(name + character).length > 49) break;
    name += character;
  }
  return {
    id: crypto.randomUUID(), updated_at: new Date().toISOString(), deleted_at: null,
    list_id: listId, position, selector: String(talkgroup.id), mode: 'A',
    name, tags: '', priority: 0,
    preempt: false, audio: true, record: true, stream: true,
  };
}
