// SPDX-License-Identifier: GPL-3.0-or-later
import { filterHistoryItem, recordingMetadataSchema, type RecordingMetadata, type RecordingSource, type Role } from '@dsdweb/remote';
import { findRecording, listRecordings } from './recordings';

// Only recordings with the host capture suffix have receiver and privacy metadata.
const captureName = /^(?<stamp>\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z)_(?<protocol>[\w-]+)_slot\d+_(?:TG|ID)(?<target>\d+)_src\d+_(?<id>[a-f0-9-]{36})__host_(?<receiver>[a-z][a-z0-9_-]{0,31})_(?<enc>[01])_(?<group>[01])\.wav$/;

function capture(name: string, receiver: string) {
  const groups = captureName.exec(name)?.groups;
  return groups?.receiver === receiver ? groups : undefined;
}

function describe({ stamp, protocol, target, id, enc, group }: Record<string, string>, bytes: number): RecordingMetadata | undefined {
  const start = Date.parse(stamp.replace(/T(\d\d)-(\d\d)-(\d\d)/, 'T$1:$2:$3'));
  const result = recordingMetadataSchema.safeParse({ id, start, bytes, enc: enc === '1', protocol_label: protocol.slice(0, 32),
    ...(group === '1' && Number(target) > 0 ? { tg_id: Number(target) } : {}) });
  return result.success ? result.data : undefined;
}

export async function hostRecordingHistory({ before = 0, limit }: { before?: number; limit: number }, receiver: string, role?: Role) {
  if (!role) return { items: [] };
  const files = await listRecordings((name) => Boolean(capture(name, receiver)));
  const items: RecordingMetadata[] = [];
  let seen = 0;
  for (const { name, size } of files) {
    const metadata = describe(capture(name, receiver)!, size);
    if (!metadata || !filterHistoryItem(role, 'recordings', metadata)) continue;
    if (seen++ < before) continue;
    if (items.length === limit) return { items, next: before + limit };
    items.push(metadata);
  }
  return { items };
}

export const openHostRecording: RecordingSource = async (id, receiver) => {
  try {
    const file = await findRecording((name) => capture(name, receiver)?.id === id);
    if (!file) return;
    const metadata = describe(capture(file.name, receiver)!, file.size);
    if (metadata) return { metadata, file };
  } catch (error) { if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error; }
};
