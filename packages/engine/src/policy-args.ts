// SPDX-License-Identifier: GPL-3.0-or-later

/** Follow and audio policy fixed for one decoder session; the decoder does not report these settings back. */
export interface DecodePolicy {
  /** Group list CSV used with `-W`: only listed talkgroups are followed. Ignored when empty. */
  followListedCsv?: string;
  /** `--enc-lockout`: encrypted calls without a usable key are not followed. */
  skipEncrypted?: boolean;
  /** Encrypted audio stays muted unless false (the decoder default is muted). */
  muteEncrypted?: boolean;
}

export function policyArgs(policy: DecodePolicy | undefined, writeFile: (path: string, bytes: Uint8Array) => void) {
  const args: string[] = [];
  if (policy?.followListedCsv?.trim()) {
    writeFile('/work/follow-groups.csv', new TextEncoder().encode(policy.followListedCsv));
    args.push('-G', '/work/follow-groups.csv', '-W');
  }
  if (policy?.skipEncrypted) args.push('--enc-lockout');
  return args;
}
