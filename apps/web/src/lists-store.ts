// SPDX-License-Identifier: GPL-3.0-or-later
import type { SyncRow, TalkgroupEntry } from '@dsdweb/shared';
import { create } from 'zustand';
import { importList, loadLists, saveGroupList, withLocalLists, type ChannelMap, type GroupList } from './trunking-lists';

interface Lists {
  maps: ChannelMap[];
  groups: GroupList[];
  mapId: string;
  groupId: string;
  loaded: boolean;
}

/** Saved channel maps and group lists, shared by the Monitor trunking block and the list tabs. */
export const useLists = create<Lists>(() => ({ maps: [], groups: [], mapId: '', groupId: '', loaded: false }));

export async function refreshLists() {
  const next = await loadLists();
  useLists.setState((state) => ({
    ...next,
    loaded: true,
    mapId: next.maps.some((list) => list.id === state.mapId) ? state.mapId : '',
    groupId: next.groups.some((list) => list.id === state.groupId) ? state.groupId : '',
  }));
}

export const selectMap = (mapId: string) => useLists.setState({ mapId });
export const selectGroup = (groupId: string) => useLists.setState({ groupId });

export async function importIntoLists(kind: 'channels' | 'groups', file: File) {
  const result = await importList(kind, file);
  await refreshLists();
  useLists.setState(kind === 'channels' ? { mapId: result.id } : { groupId: result.id });
}

export async function createGroupList(name: string, firstTalkgroup: TalkgroupEntry) {
  const list = await saveGroupList(name, [firstTalkgroup]);
  await refreshLists();
  selectGroup(list.id);
}

export async function saveChannelMap(map: { name: string; entries: ChannelMap['entries'] }, id?: string) {
  const row = await withLocalLists((store) => store.put('channel_maps', map, id));
  await refreshLists();
  return row;
}

export async function deleteChannelMap(id: string) {
  await withLocalLists((store) => store.remove('channel_maps', id));
  await refreshLists();
}

export async function saveTalkgroup(row: SyncRow<'talkgroup_rows'>) {
  await withLocalLists((store) => store.put('talkgroup_rows', row, row.id));
  await refreshLists();
}

export const selectedMap = () => { const { maps, mapId } = useLists.getState(); return maps.find((list) => list.id === mapId); };
export const selectedGroup = () => { const { groups, groupId } = useLists.getState(); return groups.find((list) => list.id === groupId); };
