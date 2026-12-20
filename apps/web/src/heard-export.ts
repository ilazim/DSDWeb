// SPDX-License-Identifier: GPL-3.0-or-later
import { appendSheet, arrayToSheet, createWorkbook, setColumnWidth, write } from 'xlsx-format';
import { encryptionFlag, systemLabel, type HeardBook, type HeardRadio, type HeardSystem, type HeardTalkgroup } from './heard';

type Row = (number | string | undefined)[];

const heardAt = (ms: number) => ms ? new Date(ms).toISOString() : undefined;

function talkgroupSheetName(talkgroup: HeardTalkgroup, used: Set<string>) {
  const alias = talkgroup.alias.replace(/[\\/:*?\[\]\p{Cc}\p{Cs}\p{Noncharacter_Code_Point}\uFFFD]+/gu, ' ').trim();
  const base = alias ? `TG ${talkgroup.id} ${alias}` : `TG ${talkgroup.id}`;
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? '' : ` (${index})`;
    // Excel caps names at 31 characters and disallows trailing apostrophes. A cut can split an emoji.
    const name = base.slice(0, 31 - suffix.length).replace(/[\p{Cs}' ]+$/u, '') + suffix;
    const key = name.normalize('NFC').toLowerCase().toUpperCase();
    if (!used.has(key)) {
      used.add(key);
      return name;
    }
  }
}

function radiosByTalkgroup(system: HeardSystem) {
  const byTalkgroup = new Map<number, HeardRadio[]>();
  for (const radio of Object.values(system.radios)) {
    for (const id of radio.talkgroups) {
      const radios = byTalkgroup.get(id);
      if (radios) radios.push(radio);
      else byTalkgroup.set(id, [radio]);
    }
  }
  return byTalkgroup;
}

function heardWorkbookSheets(book: HeardBook) {
  const systemDetails: Row[] = [[
    'System key', 'System', 'Protocol', 'Type', 'Vendor', 'NAC', 'WACN', 'P25 system ID', 'RFSS', 'P25 site',
    'DMR color code', 'DMR network', 'DMR site', 'DMR system code', 'NXDN RAN', 'Site text',
    'Control frequencies (Hz)', 'Voice frequencies (Hz)', 'First heard (UTC)', 'Last heard (UTC)',
  ]];
  const talkgroupDetails: Row[] = [[
    'System key', 'System', 'Talkgroup ID', 'Alias', 'Calls', 'Clear calls', 'Encrypted calls', 'Encryption',
    'Algorithm IDs', 'Key IDs', 'Last heard (UTC)', 'Radio sheet',
  ]];
  const sheets = [
    { sheet: 'System Details', data: systemDetails },
    { sheet: 'Observed Talkgroup Details', data: talkgroupDetails },
  ];
  const names = new Set(sheets.map(({ sheet }) => sheet.toUpperCase()));

  for (const system of Object.values(book).sort((left, right) => right.lastHeard - left.lastHeard)) {
    const label = systemLabel(system);
    systemDetails.push([
      system.key, label, system.protocol, system.type, system.vendor, system.nac, system.wacn, system.sysid, system.rfss, system.site,
      system.colorCode, system.net, system.dmrSite, system.sysCode, system.ran, system.siteText,
      system.controlHz.join(', '), system.voiceHz.join(', '), heardAt(system.firstHeard), heardAt(system.lastHeard),
    ]);

    const members = radiosByTalkgroup(system);
    for (const talkgroup of Object.values(system.talkgroups).sort((left, right) => right.lastHeard - left.lastHeard)) {
      const sheet = talkgroupSheetName(talkgroup, names);
      talkgroupDetails.push([
        system.key, label, talkgroup.id, talkgroup.alias, talkgroup.calls, talkgroup.clearCalls, talkgroup.encryptedCalls,
        encryptionFlag(talkgroup), talkgroup.algorithms.join(', '), talkgroup.keyIds.join(', '), heardAt(talkgroup.lastHeard), sheet,
      ]);

      const data: Row[] = [
        ['System key', 'System', 'Talkgroup ID', 'Talkgroup alias'],
        [system.key, label, talkgroup.id, talkgroup.alias],
        [],
        ['Radio ID', 'Radio alias', 'Calls (system total)', 'Last heard on system (UTC)'],
      ];
      for (const radio of members.get(talkgroup.id) ?? []) {
        data.push([radio.id, radio.alias, radio.calls, heardAt(radio.lastHeard)]);
      }
      sheets.push({ sheet, data });
    }
  }
  return sheets;
}

export function makeHeardWorkbook(book: HeardBook) {
  const workbook = createWorkbook();
  for (const { sheet, data } of heardWorkbookSheets(book)) {
    // arrayToSheet writes JavaScript strings as text, including aliases that start with '='.
    const worksheet = arrayToSheet(data, { dense: true });
    const widths = data[0].map(() => 10);
    for (const row of data) {
      row.forEach((value, column) => {
        widths[column] = Math.max(widths[column], Math.min(42, String(value ?? '').length + 2));
      });
    }
    widths.forEach((width, column) => setColumnWidth(worksheet, column, width));
    appendSheet(workbook, worksheet, sheet);
  }
  return write(workbook, { type: 'array', compression: true, bookSST: true });
}

export async function downloadHeardWorkbook(book: HeardBook) {
  const bytes = await makeHeardWorkbook(book);
  const blob = new Blob([new Uint8Array(bytes)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'dsdweb-heard.xlsx';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
