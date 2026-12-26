// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from 'vitest';
import { internetHostKey, inviteLink, internetAvailable, parseJoinLink, publicInviteAppUrl, rememberInternetHost } from './remote-internet';

const token = 'abcdefghijklmnopqrstuv';
const hostKey = `BA${'A'.repeat(85)}`;
const otherKey = `BA${'B'.repeat(84)}A`;

test('new invites carry the token and pinned host key in the fragment; old invites still parse', () => {
  const link = inviteLink(token, hostKey, 'https://example.test/app/');
  expect(link).toBe(`https://example.test/app/#join=${token}.${hostKey}`);
  expect(new URL(link).search).toBe('');
  expect(parseJoinLink(link)).toEqual({ token, hostKey });
  expect(parseJoinLink(`#join=${token}`)).toEqual({ token });
  expect(parseJoinLink(` ${token} `)).toEqual({ token });
  expect(parseJoinLink(`#join=${token}.bad-key`)).toBeUndefined();
  expect(parseJoinLink(`#join=${token}.${hostKey}.extra`)).toBeUndefined();
  expect(parseJoinLink(`#join=${token}.`)).toBeUndefined();
  expect(parseJoinLink('https://example.test/#join=short')).toBeUndefined();
  expect(parseJoinLink('https://example.test/#join=<script>alert(1)</script>aaaaaaaaaaaa')).toBeUndefined();
  expect(parseJoinLink('')).toBeUndefined();
});

test('receiver invites keep their fragment and parse separately from both legacy formats', () => {
  const receiver = `dsdweb-invite2.${token}`;
  const bridge = 'https://receiver.test:8766/';
  const link = inviteLink(receiver, undefined, bridge);
  expect(link).toBe(`${bridge}#join=${receiver}`);
  expect(parseJoinLink(link)).toEqual({ receiver });
  expect(parseJoinLink(`dsdweb-invite2.\n${token}`)).toEqual({ receiver });
  expect(parseJoinLink(`dsdweb-invite1.${token}`)).toEqual({ lan: `dsdweb-invite1.${token}` });
  expect(parseJoinLink(`${receiver}.extra`)).toBeUndefined();
});

test('a public invite app URL accepts an HTTPS entry path and refuses ambiguous or unsafe configuration', () => {
  expect(publicInviteAppUrl('https://preview.example.test')).toBe('https://preview.example.test/');
  expect(publicInviteAppUrl(' https://preview.example.test/dsdweb/ ')).toBe('https://preview.example.test/dsdweb/');
  for (const url of [undefined, '', '/local/', 'http://preview.example.test/', 'https://name:secret@preview.example.test/',
    'https://preview.example.test/?mode=host', 'https://preview.example.test/#join=old']) {
    expect(publicInviteAppUrl(url)).toBeUndefined();
  }
});

test('an invite pin survives a directory mismatch and cannot be bypassed by reconnecting', () => {
  expect(() => internetHostKey('new-receiver', otherKey, hostKey)).toThrow('does not match');
  expect(() => internetHostKey('new-receiver', otherKey)).toThrow('does not match');
  expect(internetHostKey('new-receiver', hostKey)).toBe(hostKey);
});

test('an existing saved pin also protects legacy invites and rejects a conflicting new invite', () => {
  expect(internetHostKey('legacy-receiver', hostKey)).toBe(hostKey);
  rememberInternetHost('legacy-receiver', hostKey);
  expect(() => internetHostKey('legacy-receiver', otherKey, otherKey)).toThrow('does not match');
  expect(internetHostKey('legacy-receiver', hostKey)).toBe(hostKey);
});

test('internet mode is hidden without a Supabase configuration', () => {
  expect(internetAvailable).toBe(false);
});
