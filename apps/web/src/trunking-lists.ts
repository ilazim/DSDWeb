// SPDX-License-Identifier: GPL-3.0-or-later
import { exportChannelMapCsv, exportGroupListCsv, importChannelMapCsv, importGroupListCsv,
  type SyncRow, type TalkgroupEntry } from '@dsdweb/shared';
import { openSyncStore } from '@dsdweb/sync';

export const csvLimit = 128 * 1024;
export type ChannelMap = SyncRow<'channel_maps'>;
export type GroupList = SyncRow<'talkgroup_lists'> & { rows: SyncRow<'talkgroup_rows'>[] };

let listScope = 'local';
/** 'local' until the user signs in and chooses to sync; then the account's id. */
export function setListScope(scope: string) { listScope = scope; }

export async function withLocalLists<T>(operation: (store: ReturnType<Awaited<ReturnType<typeof openSyncStore>>['forScope']>) => Promise<T>) {
  const store = await openSyncStore();
  try { return await operation(store.forScope(listScope)); }
  finally { store.close(); }
}

function checkCsv(csv: string) {
  if (new TextEncoder().encode(csv).length > csvLimit) throw new Error('The decoder accepts up to 128 KiB per CSV.');
  return csv;
}

export const channelCsv = (list: Pick<ChannelMap, 'entries'>) => checkCsv(exportChannelMapCsv(list.entries));
export const groupCsv = (rows: readonly TalkgroupEntry[]) => checkCsv(exportGroupListCsv(rows));

/** Use the same parser and serializer as local lists before handing text to the decoder. */
export function inlineListCsv(kind: 'channels' | 'groups', csv: string) {
  if (kind === 'channels') {
    const entries = importChannelMapCsv(csv);
    if (entries.length) return channelCsv({ entries });
  } else {
    const entries = importGroupListCsv(csv);
    if (entries.length) return groupCsv(entries);
  }
  throw new Error('The list contains no rows. Use Clear to remove it.');
}

export async function importList(kind: 'channels' | 'groups', file: File) {
  if (file.size > csvLimit) throw new Error('Choose a CSV of 128 KiB or less.');
  const csv = await file.text();
  const name = file.name.slice(0, 200) || 'Imported list';
  if (kind === 'channels') {
    const entries = importChannelMapCsv(csv);
    if (!entries.length) throw new Error('The channel map contains no rows.');
    checkCsv(exportChannelMapCsv(entries));
    return withLocalLists((store) => store.put('channel_maps', { name, entries }));
  }
  const entries = importGroupListCsv(csv);
  if (!entries.length) throw new Error('The group list contains no rows.');
  return saveGroupList(name, entries);
}

export async function saveGroupList(name: string, entries: readonly TalkgroupEntry[]) {
  groupCsv(entries);
  return withLocalLists(async (store) => {
    const list_id = crypto.randomUUID();
    // Publish the list only after its rows are committed so a failed save never becomes selectable.
    const ids: string[] = [];
    try {
      for (const [position, entry] of entries.entries()) {
        const row = await store.put('talkgroup_rows', { ...entry, list_id, position });
        ids.push(row.id);
      }
      return await store.put('talkgroup_lists', { name }, list_id);
    } catch (error) {
      await Promise.allSettled(ids.map((id) => store.remove('talkgroup_rows', id)));
      throw error;
    }
  });
}

export async function loadLists() {
  return withLocalLists(async (store) => {
    const [maps, lists, rows] = await Promise.all([
      store.list('channel_maps'), store.list('talkgroup_lists'), store.list('talkgroup_rows'),
    ]);
    return { maps, groups: lists.map((list) => ({ ...list,
      rows: rows.filter((row) => row.list_id === list.id).sort((a, b) => a.position - b.position),
    })) };
  });
}
