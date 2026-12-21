// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import { fromBase64Url, lengthPrefixed, randomToken, toBase64Url } from './encoding';
import { verifySignature, type Identity } from './identity';
import { publicKeySchema, signatureSchema } from './protocol';

export const invitePrefix = 'dsdweb-invite1.';
export const receiverInvitePrefix = 'dsdweb-invite2.';
export const maxInviteText = 2048;
const defaultTtlMs = 24 * 3600 * 1000;
const roleIds = ['owner', 'operator', 'listener', 'monitor', 'feed'] as const;
export const inviteRoleIds = roleIds;
const noControl = /^[^\u0000-\u001f\u007f]*$/;

const fields = {
  h: publicKeySchema,
  r: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  l: z.string().max(64).regex(noControl),
  i: z.string().min(16).max(43).regex(/^[A-Za-z0-9_-]+$/),
  e: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  a: z.string().min(1).max(250).optional(),
  s: signatureSchema,
};
const wire = z.strictObject({ v: z.literal(1), ...fields });
export const receiverMailboxSchema = z.uuid();
const receiverWire = z.strictObject({ v: z.literal(2), ...fields, m: receiverMailboxSchema.optional() });

export interface Invite {
  /** The host's public key, which the client pins. */
  host: string;
  /** A built-in role id or the id of one of the owner's custom roles; the host resolves it and refuses an unknown one. */
  role: string;
  /** A name for the receiver, for display only. */
  label: string;
  id: string;
  /** Milliseconds since the epoch, or null for no expiry. */
  expires: number | null;
  endpoint?: string;
}

export interface ReceiverInvite extends Invite {
  /** A receiver in the app's configured hosted mailbox, never a caller-provided API URL. */
  mailbox?: string;
}

export function lanPairingEndpoint(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.origin.length > 250) {
    throw new Error('Enter the HTTPS address of the LAN pairing bridge, without a path.');
  }
  return url.origin;
}

const statement = (invite: Invite) =>
  lengthPrefixed('dsdweb-remote/v1/invite', [invite.host, invite.role, invite.label, invite.id, String(invite.expires),
    ...(invite.endpoint ? [invite.endpoint] : [])]);

const receiverStatement = (invite: ReceiverInvite) => lengthPrefixed('dsdweb-remote/v2/invite', [
  invite.host, invite.role, invite.label, invite.id, String(invite.expires), invite.endpoint ?? '', invite.mailbox ?? '',
]);

/**
 * An invite carries the host key and the role. The host signs it, so a changed role, name, expiry or id is rejected.
 * The signature is made with the key inside the invite: it detects damage and edits, it does not prove who handed the invite over.
 * The invite must reach the client over a channel the people trust (in person, a QR code); the host key is pinned from it.
 */
export async function createInvite(
  identity: Identity,
  options: { role: Invite['role']; label: string; ttlMs?: number | null; now?: number; endpoint?: string },
): Promise<{ invite: Invite; text: string }> {
  const invite: Invite = {
    host: identity.publicKey, role: options.role, label: options.label.trim().slice(0, 64), id: randomToken(),
    expires: options.ttlMs === null ? null : (options.now ?? Date.now()) + (options.ttlMs ?? defaultTtlMs),
    ...(options.endpoint && { endpoint: lanPairingEndpoint(options.endpoint) }),
  };
  const s = await identity.sign(statement(invite));
  const json = JSON.stringify({ v: 1, h: invite.host, r: invite.role, l: invite.label, i: invite.id, e: invite.expires, a: invite.endpoint, s });
  return { invite, text: invitePrefix + toBase64Url(new TextEncoder().encode(json)) };
}

export async function decodeInvite(text: string, now = Date.now()): Promise<Invite> {
  const trimmed = text.replace(/\s+/g, '');
  if (trimmed.length > maxInviteText || !trimmed.startsWith(invitePrefix)) throw new TypeError('not a DSDWeb invite');
  let parsed: z.infer<typeof wire>;
  try {
    parsed = wire.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(trimmed.slice(invitePrefix.length)))));
  } catch { throw new TypeError('not a valid DSDWeb invite'); }
  const invite: Invite = { host: parsed.h, role: parsed.r, label: parsed.l, id: parsed.i, expires: parsed.e,
    ...(parsed.a !== undefined && { endpoint: parsed.a }) };
  if (!(await verifySignature(invite.host, statement(invite), parsed.s))) throw new TypeError('the invite was altered');
  if (invite.endpoint) invite.endpoint = lanPairingEndpoint(invite.endpoint);
  if (invite.expires !== null && invite.expires <= now) throw new TypeError('the invite has expired');
  return invite;
}

/** A single receiver invite can name either route or both. The host still decides admission. */
export async function createReceiverInvite(
  identity: Identity,
  options: { role: string; label: string; ttlMs?: number | null; now?: number; endpoint?: string; mailbox?: string },
): Promise<{ invite: ReceiverInvite; text: string }> {
  const { endpoint, mailbox } = options;
  if (!endpoint && !mailbox) throw new TypeError('A receiver invite needs an available route.');
  const invite: ReceiverInvite = {
    host: identity.publicKey,
    role: options.role,
    label: options.label.trim().slice(0, 64),
    id: randomToken(),
    expires: options.ttlMs === null ? null : (options.now ?? Date.now()) + (options.ttlMs ?? defaultTtlMs),
    ...(endpoint && { endpoint: lanPairingEndpoint(endpoint) }),
    ...(mailbox && { mailbox: receiverMailboxSchema.parse(mailbox) }),
  };
  const body = receiverWire.parse({ v: 2, h: invite.host, r: invite.role, l: invite.label, i: invite.id, e: invite.expires,
    a: invite.endpoint, m: invite.mailbox, s: await identity.sign(receiverStatement(invite)) });
  const text = receiverInvitePrefix + toBase64Url(new TextEncoder().encode(JSON.stringify(body)));
  if (text.length > maxInviteText) throw new RangeError('The receiver invite is too large.');
  return { invite, text };
}

export async function decodeReceiverInvite(text: string, now = Date.now()): Promise<ReceiverInvite> {
  const trimmed = text.replace(/\s+/g, '');
  if (!trimmed.startsWith(receiverInvitePrefix) || trimmed.length > maxInviteText) throw new TypeError('not a DSDWeb receiver invite');
  let parsed: z.infer<typeof receiverWire>;
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(trimmed.slice(receiverInvitePrefix.length)));
    parsed = receiverWire.parse(JSON.parse(json));
  } catch { throw new TypeError('not a valid DSDWeb receiver invite'); }
  const invite: ReceiverInvite = { host: parsed.h, role: parsed.r, label: parsed.l, id: parsed.i, expires: parsed.e,
    ...(parsed.a !== undefined && { endpoint: parsed.a }), ...(parsed.m !== undefined && { mailbox: parsed.m }) };
  if (!(await verifySignature(invite.host, receiverStatement(invite), parsed.s))) throw new TypeError('the invite was altered');
  if (!invite.endpoint && !invite.mailbox) throw new TypeError('the receiver invite has no route');
  if (invite.endpoint && lanPairingEndpoint(invite.endpoint) !== invite.endpoint) throw new TypeError('invalid LAN bridge address');
  if (invite.expires !== null && invite.expires <= now) throw new TypeError('the invite has expired');
  return invite;
}
