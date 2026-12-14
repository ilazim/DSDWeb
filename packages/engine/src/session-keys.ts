// SPDX-License-Identifier: GPL-3.0-or-later
import { sessionKeysSchema, type RadioKey } from '@dsdweb/shared';

const directFlags = {
  'basic-privacy': '-b', 'hytera-bp': '-H', aes: '-H', 'rc4-des': '-1',
  'nxdn-dpmr-scrambler': '-R', 'tyt-bp': '-2', 'tyt-pc4': '-!', 'retevis-rc2': '-@',
  'tyt-aes': '-5', 'baofeng-pc5': '--dmr-baofeng-pc5', 'csi-ee72': '--dmr-csi-ee72',
  'kenwood-scrambler': '-9', 'anytone-bp': '-A', 'm17-scrambler': '--m17-scrambler-key',
  'm17-aes': '--m17-aes-key',
} as const;

function streamSpec({ bits, hex, offset, step }: Extract<RadioKey, { kind: 'keystream' }>['value']) {
  return [bits, hex, offset, step].filter(part => part !== undefined).join(':');
}

export function sessionKeyArgs(keys: readonly RadioKey[], writeFile: (path: string, bytes: Uint8Array) => void) {
  const parsed = sessionKeysSchema.safeParse(keys);
  if (!parsed.success) throw new Error('Invalid decoder session keys');
  const args: string[] = [];
  const encoder = new TextEncoder();
  function csv(flag: string, filename: string, header: string, rows: string[]) {
    const path = `/work/${filename}.csv`;
    const bytes = encoder.encode([header, ...rows, ''].join('\n'));
    try { writeFile(path, bytes); } finally { bytes.fill(0); }
    args.push(flag, path);
  }
  for (const { kind, value } of parsed.data) {
    switch (kind) {
      case 'decimal-keyring':
        csv('-k', 'keys-dec', 'key_id,value', value.map(({ id, key }) => `${id},${key}`));
        break;
      case 'hex-keyring':
        csv('-K', 'keys-hex', 'keyid(hex),value0,value1,value2,value3',
          value.map(({ id, words }) => [id.toString(16), ...words].join(',')));
        break;
      case 'vertex-keystreams':
        csv('--dmr-vertex-ks-csv', 'vertex-keys', 'key_hex,keystream_spec',
          value.map(({ key, stream }) => `${key},${streamSpec(stream)}`));
        break;
      case 'dmr-talkgroup-map':
        csv('--dmr-tg-key-csv', 'dmr-map', 'tg,keyid',
          value.map(({ talkgroup, keyId }) => `${talkgroup},${keyId.toString(16)}`));
        break;
      case 'keystream':
        args.push('-S', streamSpec(value));
        break;
      case 'tetra-network':
        args.push('--tetra-key', [value.mcc, value.mnc, value.key, value.algorithm].filter(part => part !== undefined).join(','));
        break;
      case 'tetra-channel':
        args.push('--tetra-key', `${value.mcc},${value.mnc},${value.key},la=${value.locationArea},cc=${value.colourCode},carrier=${value.carrier}`);
        break;
      case 'tyt-aes':
      case 'tyt-pc4':
      case 'retevis-rc2':
      case 'aes':
        args.push(directFlags[kind], value.match(/.{16}/g)!.join(' '));
        break;
      default:
        args.push(directFlags[kind], String(value));
    }
  }
  return args;
}
