// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';

const integer = (max: number, min = 0) => z.number().int().min(min).max(max);
const hex = (widths: readonly number[]) => z.string().regex(/^[a-f\d]+$/i)
  .refine(value => widths.includes(value.length), 'Invalid hex key length');
const hexWord = z.string().regex(/^[a-f\d]{1,16}$/i);
const nonzero = (value: string) => !/^0+$/.test(value);
const decWord = z.string().regex(/^\d{1,20}$/).refine(value => BigInt(value) <= 0xffffffffffn);
const keystream = z.object({
  bits: integer(882, 1),
  hex: z.string().regex(/^(?:[a-f\d]{2}){1,112}$/i),
  offset: integer(0xffffffff).optional(),
  step: integer(0xffffffff).optional(),
}).refine(({ bits, hex, offset, step }) => hex.length >= Math.ceil(bits / 8) * 2
  && (step === undefined || offset !== undefined));

// One entry for each supported CLI key input. Names follow docs/cli.md and csv-formats.md.
const withValue = <const K extends string, S extends z.ZodType>(kind: K, value: S) =>
  z.object({ kind: z.literal(kind), value });
const tetraNetwork = z.object({ mcc: integer(1023), mnc: integer(16383), key: hex([20]),
  algorithm: z.enum(['tea1', 'tea2', 'tea3']).optional() });
const tetraChannel = z.object({ mcc: integer(1023), mnc: integer(16383), key: hex([8]),
  locationArea: integer(16383), colourCode: integer(63), carrier: integer(4095) });
export const radioKeySchema = z.discriminatedUnion('kind', [
  withValue('basic-privacy', integer(255)),
  withValue('hytera-bp', hex([10])),
  withValue('aes', hex([32, 64])),
  withValue('rc4-des', hexWord),
  withValue('nxdn-dpmr-scrambler', integer(32767)),
  withValue('tyt-bp', hex([4])),
  withValue('tyt-pc4', hex([32, 64])),
  withValue('retevis-rc2', hex([32, 64])),
  withValue('tyt-aes', hex([32])),
  withValue('baofeng-pc5', hex([32, 64])),
  withValue('csi-ee72', hex([18])),
  withValue('kenwood-scrambler', integer(32767)),
  withValue('anytone-bp', hex([4])),
  withValue('keystream', keystream),
  withValue('m17-scrambler', hex([2, 4, 6]).refine(nonzero)),
  withValue('m17-aes', hex([32, 48, 64]).refine(nonzero)),
  withValue('tetra-network', tetraNetwork),
  withValue('tetra-channel', tetraChannel),
  withValue('decimal-keyring', z.array(z.object({ id: integer(0xffffff), key: decWord })).min(1).max(65536)),
  withValue('hex-keyring', z.array(z.object({ id: integer(0xffff), words: z.array(hexWord).min(1).max(4) })).min(1).max(65536)),
  withValue('vertex-keystreams', z.array(z.object({ key: hexWord, stream: keystream })).min(1).max(64)),
  withValue('dmr-talkgroup-map', z.array(z.object({ talkgroup: integer(0xffffff, 1), keyId: integer(255) })).min(1).max(65536)),
]);
export type RadioKey = z.infer<typeof radioKeySchema>;

// These CLI options share the same native state slot even across protocols.
const sharedSlots: Partial<Record<RadioKey['kind'], string>> = {
  aes: 'aes', 'hytera-bp': 'aes', 'm17-aes': 'aes',
  'rc4-des': 'scalar', 'nxdn-dpmr-scrambler': 'scalar', 'm17-scrambler': 'scalar',
};
export const sessionKeysSchema = z.array(radioKeySchema).max(40).superRefine((entries, ctx) => {
  const flags = new Set<string>();
  let tetraKeys = 0;
  for (const { kind } of entries) {
    if (kind === 'tetra-network' || kind === 'tetra-channel') {
      if (++tetraKeys <= 16) continue;
    } else {
      const slot = sharedSlots[kind] ?? kind;
      if (!flags.has(slot)) {
        flags.add(slot);
        continue;
      }
    }
    ctx.addIssue({ code: 'custom', message: 'Conflicting or excessive session keys' });
    break;
  }
});
