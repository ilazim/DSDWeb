// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';

const integer = (min: number, max: number) => z.number().int().min(min).max(max);
const utf8 = new TextEncoder();
const csvText = (bytes: number) => z.string().refine(value => !/[,\r\n\0]/.test(value) && utf8.encode(value).length <= bytes);
const hz = integer(100000, 2147483647);
const name = z.string().min(1).max(200);

export const channelEntrySchema = z.object({
  channel_number: integer(0, 65534), frequency_hz: hz, name: csvText(63),
  mode: z.enum(['', 'p25', 'dmr', 'nxdn96', 'nxdn48', 'dpmr', 'dstar', 'ysf', 'm17', 'tetra-dmo', 'nfm', 'am']),
});

const maxId = 4294967295;
const selector = z.string().refine(value => {
  if (/^\d+$/.test(value)) return Number(value) <= maxId;
  const range = /^(\d+)-(\d+)$/.exec(value);
  if (range) return Number(range[1]) <= Number(range[2]) && Number(range[2]) <= maxId;
  return /^(?:[0-9x]{0,10}\*|[0-9x]{1,10})$/.test(value);
}, 'Invalid dsd-neo talkgroup selector');

export const talkgroupEntrySchema = z.object({
  selector, mode: csvText(7), name: csvText(49), tags: csvText(49),
  priority: integer(0, 100), preempt: z.boolean(), audio: z.boolean(), record: z.boolean(), stream: z.boolean(),
});

export type ChannelEntry = z.infer<typeof channelEntrySchema>;
export type TalkgroupEntry = z.infer<typeof talkgroupEntrySchema>;

// Keep this allowlist explicit. Zod strips unknown properties, including nested fields.
export const syncDataSchemas = {
  profiles: z.object({ display_name: name }),
  radio_profiles: z.object({ name, input: z.enum(['wav', 'iq', 'microphone', 'rtl-sdr']),
    frequency_hz: hz.nullable(), gain_db: integer(1, 49).nullable(), ppm: integer(-300, 300),
    bias_tee: z.boolean(), decode_mode: z.enum(['auto', 'p25-phase1', 'dmr']) }),
  systems: z.object({ name, protocol: z.enum(['p25', 'dmr', 'nxdn', 'edacs']),
    control_channels: z.array(hz), channel_map_id: z.uuid().nullable(), trunking: z.boolean() }),
  channel_maps: z.object({ name, entries: z.array(channelEntrySchema) }),
  talkgroup_lists: z.object({ name }),
  talkgroup_rows: talkgroupEntrySchema.extend({ list_id: z.uuid(), position: integer(0, 2147483647) }),
  settings: z.object({ theme: z.enum(['system', 'graphite', 'steel', 'phosphor', 'warm-night', 'high-contrast', 'dark', 'light', 'amber', 'red', 'oled', 'oled-red']), volume: z.number().min(0).max(1),
    muted: z.boolean(), polarity_inverted: z.boolean() }),
} as const;

export type SyncTable = keyof typeof syncDataSchemas;
export const syncTables = Object.keys(syncDataSchemas) as SyncTable[];
export type SyncData<T extends SyncTable> = z.infer<(typeof syncDataSchemas)[T]>;
export const syncOwnerSchema = z.uuid();
const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
const metadata = z.object({ id: z.uuid(), updated_at: timestamp, deleted_at: timestamp.nullable() });
type Rows = { [T in SyncTable]: SyncData<T> & z.infer<typeof metadata> };
export type SyncRow<T extends SyncTable = SyncTable> = Rows[T];

export function parseSyncRow<T extends SyncTable>(table: T, row: unknown): SyncRow<T> {
  return { ...syncDataSchemas[table].parse(row), ...metadata.parse(row) } as SyncRow<T>;
}
