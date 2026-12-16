// SPDX-License-Identifier: GPL-3.0-or-later
import { defaultReceiverId, openHostDb, type HostDatabase } from '@dsdweb/remote';
import { radioNameList } from '@dsdweb/shared';
import { create } from 'zustand';
import { csvLimit } from './trunking-lists';

type RadioList = { csv: string; lookup: ReturnType<typeof radioNameList> };
type Lists = ReadonlyMap<string, RadioList>;
const empty: Lists = new Map();
export const useRadioNames = create<{ receivers: ReadonlyMap<string, Lists> }>(() => ({ receivers: new Map() }));

function setLists(receiver: string, lists: Lists) {
  useRadioNames.setState(({ receivers }) => {
    const next = new Map(receivers);
    if (lists.size) next.set(receiver, lists);
    else next.delete(receiver);
    return { receivers: next };
  });
}

function listsFor(receiver: string) {
  return useRadioNames.getState().receivers.get(receiver) ?? empty;
}

export const lookupRadioName = (receiver: string) => (scope: string, id: number) => listsFor(receiver).get(scope)?.lookup(id);

let loading: Promise<void> | undefined;
export function loadRadioNames(db: HostDatabase) {
  loading ??= (async () => {
    const entries = db.transaction('radioNames').store;
    const lists = new Map<string, RadioList>();
    for (let cursor = await entries.openCursor(); cursor; cursor = await cursor.continue()) {
      const [receiver, scope] = cursor.key;
      if (receiver === defaultReceiverId) lists.set(scope, { csv: cursor.value, lookup: radioNameList(cursor.value) });
    }
    setLists(defaultReceiverId, lists);
  })().catch((error: unknown) => { loading = undefined; throw error; });
  return loading;
}

export async function saveRadioNames(receiver: string, scope: string, csv: string) {
  if (new TextEncoder().encode(csv).length > csvLimit) throw new Error('Choose a CSV of 128 KiB or less.');
  const list = csv.trim() ? { csv, lookup: radioNameList(csv) } : undefined;
  if (receiver === defaultReceiverId) {
    const db = await openHostDb();
    try {
      await loadRadioNames(db);
      if (list) await db.put('radioNames', list.csv, [receiver, scope]);
      else await db.delete('radioNames', [receiver, scope]);
    } finally { db.close(); }
  }
  const lists = new Map(listsFor(receiver));
  if (list) lists.set(scope, list);
  else lists.delete(scope);
  setLists(receiver, lists);
}

export function forgetReceiverRadioNames(receiver: string) {
  if (receiver !== defaultReceiverId) setLists(receiver, empty);
}
