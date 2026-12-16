// SPDX-License-Identifier: GPL-3.0-or-later
import { channelEntrySchema, talkgroupEntrySchema, type ChannelEntry, type TalkgroupEntry } from './sync-rows';

// dsd-neo lists are positional comma-separated text, without CSV quoting.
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

/** Read the display columns of a dsd-neo source ID list. Policy columns are never applied here. */
function importRadioNamesCsv(csv: string) {
  if (!/^[\t ]*id[\t ]*,[\t ]*name[\t ]*(?:,|\r|\n|$)/i.test(csv.replace(/^\uFEFF/, ''))) {
    throw new Error('Start the source ID CSV with an id,name header.');
  }
  const utf8 = new TextEncoder();
  return parseLines(csv, ([id, name = ''], header) => {
    const selector = id.toLowerCase().replace(/\*+/g, '*');
    if (utf8.encode(name).length > 49 || /\0/.test(name) || (!name && header[2] !== 'mode')) throw new Error('Invalid name');
    const range = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(selector);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2] ?? range[1]);
      if (start > end || end > 0xffffffff) throw new Error('Invalid range');
      return { name, start, end, exact: start === end } as const;
    }
    if (!/^(?!0)[\dx*]{1,15}$/.test(selector)) throw new Error('Invalid pattern');
    const fixed = selector.replaceAll('*', '');
    // A leading star needs one nonzero digit if omitting it would leave a leading zero.
    const minimum = fixed.startsWith('0') && fixed.length > 1 ? `1${fixed}` : fixed.replace(/^x/, '1');
    if (Number(minimum.replaceAll('x', '0')) > 0xffffffff) throw new Error('Invalid pattern');
    return { name, pattern: selector } as const;
  }).filter(({ name }) => name);
}

/** Compile a display list once; lookups use dsd-neo's exact, range, and digit-pattern precedence. */
export function radioNameList(csv: string): (id: number) => string | undefined {
  const exact = new Map<number, string>();
  const ranges: { start: number; end: number; name: string }[] = [];
  const patterns: { match: RegExp; digits: number; star: boolean; name: string }[] = [];
  for (const row of importRadioNamesCsv(csv)) {
    if ('pattern' in row && row.pattern !== undefined) {
      const match = new RegExp(`^${row.pattern.replaceAll('x', '\\d').replaceAll('*', '\\d*')}$`);
      patterns.push({ match, digits: row.pattern.replace(/\D/g, '').length, star: row.pattern.includes('*'), name: row.name });
    } else if (row.exact) {
      if (!exact.has(row.start)) exact.set(row.start, row.name);
    } else {
      ranges.push(row);
    }
  }
  ranges.reverse().sort((a, b) => (a.end - a.start) - (b.end - b.start));
  patterns.reverse().sort((a, b) => b.digits - a.digits || Number(a.star) - Number(b.star));
  return (id) => !Number.isInteger(id) || id <= 0 || id > 0xffffffff ? undefined
    : exact.get(id) ?? ranges.find(({ start, end }) => id >= start && id <= end)?.name
    ?? patterns.find(({ match }) => match.test(String(id)))?.name;
}
