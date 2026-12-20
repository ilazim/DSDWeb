// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { newInviteToken } from './remote-directory';

test('an invite token is random, and only its SHA-256 is sent as the hash', async () => {
  const [a, b] = [await newInviteToken(), await newInviteToken()];
  expect(a.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(a.token).not.toBe(b.token);
  expect(a.hash).toBe(`\\x${createHash('sha256').update(a.token).digest('hex')}`);
  expect(a.hash).not.toContain(a.token);
});
