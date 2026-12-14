// SPDX-License-Identifier: GPL-3.0-or-later
import { channelEntrySchema, talkgroupEntrySchema, type ChannelEntry, type TalkgroupEntry } from './sync-rows';

// dsd-neo -C and -G are positional comma-separated text, without CSV quoting.
function parseLines<T>(csv: string, parse: (cells: string[], header: string[]) => T): T[] {
  const lines = csv.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const header = lines.shift()!.split(',').map(cell => cell.trim().toLowerCase());
  return lines.flatMap((line, index) => {
    if (!line.trim() || /^\s*#/.test(line)) return [];
    try { return [parse(line.split(',').map(cell => cell.trim()), header)]; }
    catch { throw new Error(`Invalid dsd-neo CSV row ${index + 2}`); }
  });
}

function decimal(value = '') {
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

function channelNumber(value: string) {
  const pair = /^(\d+)-(\d+)$/.exec(value);
  if (pair) {
    const [, iden, channel] = pair.map(Number);
    return iden <= 15 && channel <= 4095 ? iden * 4096 + channel : NaN;
  }
  if (/^0x[\da-f]+$/i.test(value) || /^(?=[\da-f]*[a-f])[\da-f]+$/i.test(value)) return Number.parseInt(value, 16);
  return decimal(value);
}

export function importChannelMapCsv(csv: string): ChannelEntry[] {
  return parseLines(csv, (cells, header) => {
    const field = (name: string) => cells[header.indexOf(name, 2)] ?? '';
    return channelEntrySchema.parse({ channel_number: channelNumber(cells[0]), frequency_hz: decimal(cells[1]),
      name: field('name'), mode: field('mode').toLowerCase() });
  });
}

export function exportChannelMapCsv(entries: readonly ChannelEntry[]) {
  return ['channel_number,frequency_hz,name,mode', ...entries.map(entry => {
    const { channel_number, frequency_hz, name, mode } = channelEntrySchema.parse(entry);
    return [channel_number, frequency_hz, name, mode].join(',');
  })].join('\n') + '\n';
}

const policy = ['priority', 'preempt', 'audio', 'record', 'stream', 'tags'];
function flag(value: string | undefined, fallback: boolean) {
  if (!value) return fallback;
  if (/^(?:true|yes|on|1)$/i.test(value)) return true;
  if (/^(?:false|no|off|0)$/i.test(value)) return false;
  throw new Error('Invalid boolean');
}

export function importGroupListCsv(csv: string): TalkgroupEntry[] {
  return parseLines(csv, (cells, header) => {
    const field = (index: number) => policy.slice(0, index + 1).every((name, i) => header[i + 3] === name)
      ? cells[index + 3] : undefined;
    const mode = cells[1] ?? '';
    const allowed = mode !== 'B' && mode !== 'DE';
    const audio = allowed && flag(field(2), allowed);
    const basicTags = /^(?:tag|tags|category)$/.test(header[3] ?? '') || /^tag\s+\(/.test(header[3] ?? '');
    return talkgroupEntrySchema.parse({ selector: (cells[0] ?? '').toLowerCase(), mode, name: cells[2] ?? '',
      tags: field(5) ?? (basicTags ? cells[3] : '') ?? '', priority: field(0) ? decimal(field(0)) : 0,
      preempt: flag(field(1), false), audio, record: audio && flag(field(3), allowed),
      stream: audio && flag(field(4), allowed) });
  });
}

export function exportGroupListCsv(entries: readonly TalkgroupEntry[]) {
  return [`id,mode,name,${policy.join(',')}`, ...entries.map(entry => {
    const { selector, mode, name, priority, preempt, audio, record, stream, tags } = talkgroupEntrySchema.parse(entry);
    return [selector, mode, name, priority, preempt, audio, record, stream, tags].join(',');
  })].join('\n') + '\n';
}
