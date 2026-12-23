// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import { maxDelaySeconds, permissions, receiverIdPattern } from './permissions';
import { utf8Length } from './encoding';

/** 3: the `live.encryption` permission and the encrypted/decrypted marker on `audible` entries. Strict schemas reject both in v2. */
export const PROTOCOL_VERSION = 3;

/** Engine telemetry topics that may be streamed. `result` is per-requester and never broadcast. */
export const topics = ['status', 'system', 'call', 'event', 'metrics', 'quality', 'positions'] as const;
export type Topic = (typeof topics)[number];

export const limits = {
  /** Largest message on the reliable channel, in UTF-8 bytes. */
  reliableBytes: 128 * 1024,
  /** Largest message on the unreliable spectrum channel. */
  spectrumBytes: 16 * 1024,
  pendingRequests: 32,
  historyPage: 200,
  audibleCalls: 256,
} as const;

export const errorCodes = [
  'bad_message', 'unsupported_version', 'too_large', 'unauthorized', 'denied', 'unknown_command',
  'invalid_params', 'busy', 'failed', 'timeout', 'closed', 'locked',
] as const;
export type ErrorCode = (typeof errorCodes)[number];

const base64url = (min: number, max = min) => z.string().min(min).max(max).regex(/^[A-Za-z0-9_-]+$/);
/** Uncompressed P-256 point, 65 bytes. */
export const publicKeySchema = base64url(87);
/** P-256 ECDSA signature in IEEE P1363 form, 64 bytes. */
export const signatureSchema = base64url(86);
export const nonceSchema = base64url(22, 43);
const requestId = z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/);
const commandName = z.string().min(1).max(64).regex(/^[a-z][a-z0-9_.]*$/);
const params = z.record(z.string().max(64), z.unknown());
const text = (max: number) => z.string().max(max);

export const maxSelectedTalkgroups = 256;
const talkgroupId = z.number().int().min(0).max(0xffffff);
export const receiveSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('allAllowed') }),
  z.strictObject({ kind: z.literal('only'), ids: z.array(talkgroupId).max(maxSelectedTalkgroups)
    .refine((ids) => new Set(ids).size === ids.length, 'talkgroups must be unique') }),
]);
export type ReceiveSelection = z.infer<typeof receiveSelectionSchema>;
export const receiveAudioModes = ['priority', 'mix'] as const;
export type ReceiveAudioMode = (typeof receiveAudioModes)[number];
export const receivePreferencesSchema = z.strictObject({ selection: receiveSelectionSchema, audioMode: z.enum(receiveAudioModes) });
export type ReceivePreferences = z.infer<typeof receivePreferencesSchema>;
export const defaultReceivePreferences = { selection: { kind: 'allAllowed' }, audioMode: 'priority' } as const satisfies ReceivePreferences;
export const receiveStateSchema = z.strictObject({ revision: z.number().int().nonnegative(), effectiveSelection: receiveSelectionSchema,
  audioMode: z.enum(receiveAudioModes) });
export type ReceiveState = z.infer<typeof receiveStateSchema>;

const v = z.literal(PROTOCOL_VERSION);
const message = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.strictObject({ v, type: z.literal(type), ...shape });

export const roleSummarySchema = z.strictObject({
  name: text(64),
  permissions: z.array(z.enum(permissions)).max(permissions.length),
});
export type RoleSummary = z.infer<typeof roleSummarySchema>;

/** In-band renegotiation: the host adds the audio track after it knows the role, so no code exchange is needed. */
const rtcBody = <K extends 'offer' | 'answer'>(kind: K) => ({ kind: z.literal(kind), sdp: z.string().min(1).max(32 * 1024) });
/** What is audible right now, in step with the audio: only calls the role was allowed to hear. */
const audibleCall = z.strictObject({
  callId: text(128).optional(),
  kind: z.enum(['group', 'private', 'data', 'other']).optional(),
  slot: z.number().int().min(0).max(7),
  tg_id: z.number().int().min(0).max(0xffffff),
  tg_text: text(64).optional(),
  protocol_label: text(32).optional(),
  /** Present only for an encrypted call the client hears, which means the host applied a key. No more than that is claimed. */
  enc: z.literal(true).optional(),
  decrypted: z.literal(true).optional(),
});
export type AudibleCall = z.infer<typeof audibleCall>;

const errorBody = z.strictObject({ code: z.enum(errorCodes), message: text(200) });
export const historyKinds = ['events', 'recordings'] as const;
/** How much a client asks the host to send: everything, no spectrum and fewer metrics, or audio only. A client can only ask for less. */
export const bandwidthModes = ['full', 'low', 'audio', 'text'] as const;
export type BandwidthMode = (typeof bandwidthModes)[number];
const lowTopics: ReadonlySet<Topic> = new Set<Topic>(['status', 'system', 'call', 'event']);
export const modeAllowsTopic = (mode: BandwidthMode, topic: Topic) => mode === 'full' || ((mode === 'low' || mode === 'text') && lowTopics.has(topic));
export const modeAllowsSpectrum = (mode: BandwidthMode) => mode === 'full';
const nameEntry = z.strictObject({ id: z.number().int().min(0).max(0xffffff), name: text(49) });
export const maxSharedNames = 1000;
export const lockActions = ['request', 'release', 'takeover'] as const;
/** What a client with control permissions is told about the control lock. `requests` is filled only for the holder and for member managers. */
export const lockStateSchema = z.strictObject({
  holder: z.strictObject({ name: text(64), you: z.boolean() }).nullable(),
  requests: z.array(text(64)).max(16),
  idleLeftMs: z.number().int().min(0).max(3_600_000).optional(),
});
export type LockStateMessage = z.infer<typeof lockStateSchema>;
export const spectrumKinds = ['spectrum', 'waterfall', 'constellation', 'eye'] as const;
/** What feeds a receiver, as the host reports it in the health line. */
export const inputKinds = ['none', 'wav', 'iq', 'rtl-sdr', 'bridge', 'microphone'] as const;
export type InputKind = (typeof inputKinds)[number];
const usbRecoveryStates = ['retrying', 'failed'] as const;
export type UsbRecovery = (typeof usbRecoveryStates)[number];
const receiverId = z.string().regex(receiverIdPattern);
const selection = z.number().int().nonnegative();
const receiverTarget = z.strictObject({ receiver: receiverId, selection });
export type ReceiverTarget = z.infer<typeof receiverTarget>;
const receiverEntry = z.strictObject({ id: receiverId, name: text(64), input: z.enum(inputKinds), up: z.boolean() });
export type ReceiverEntry = z.infer<typeof receiverEntry>;
export const maxReceivers = 16;

/** Sent by a client to the host. */
export const clientMessageSchema = z.discriminatedUnion('type', [
  message('hello', { clientKey: publicKeySchema, nonce: nonceSchema, name: text(64).optional(), mode: z.enum(bandwidthModes).optional() }),
  message('auth', { signature: signatureSchema, receivePreferences: receivePreferencesSchema }),
  message('receive_preferences', { id: requestId, ...receivePreferencesSchema.shape }),
  message('request', { id: requestId, command: commandName, params: params.optional(), target: receiverTarget.optional() }),
  message('history', {
    id: requestId, kind: z.enum(historyKinds),
    before: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(limits.historyPage),
  }),
  message('lock', { id: requestId, action: z.enum(lockActions), target: receiverTarget.optional() }),
  message('ping', { t: z.number() }),
  message('rtc', rtcBody('answer')),
  message('mode', { mode: z.enum(bandwidthModes) }),
  /** Asks to be served by another receiver. The host decides; the reply is `ok` or `denied`. */
  message('receiver', { id: requestId, receiver: receiverId, receivePreferences: receivePreferencesSchema.optional() }),
  /** What the client measures on its side, for the host's dashboard. Numbers only, clamped by the schema. */
  message('report', { concealedPct: z.number().min(0).max(100), delayMs: z.number().int().min(0).max(maxDelaySeconds * 1000 + 10_000) }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

/** Sent by the host to a client. */
export const hostMessageSchema = z.discriminatedUnion('type', [
  message('host_hello', { hostKey: publicKeySchema, nonce: nonceSchema, signature: signatureSchema }),
  message('ready', { role: roleSummarySchema, receive: receiveStateSchema }),
  message('receive_state', { receive: receiveStateSchema }),
  message('event_remove', { key: text(256) }),
  message('live', { topic: z.enum(topics), data: z.record(z.string(), z.unknown()) }),
  message('spectrum', {
    kind: z.enum(spectrumKinds), seq: z.number().int().min(0),
    receiver: receiverId.optional(),
    selection: selection.optional(),
    centerHz: z.number().optional(), spanHz: z.number().optional(), samplesPerSymbol: z.number().int().min(0).max(1024).optional(), bins: base64url(1, 8192),
  }),
  z.discriminatedUnion('ok', [
    message('reply', { id: requestId, ok: z.literal(true), result: z.unknown().optional() }),
    message('reply', { id: requestId, ok: z.literal(false), error: errorBody }),
  ]),
  message('history_page', {
    id: requestId, kind: z.enum(historyKinds),
    items: z.array(z.record(z.string(), z.unknown())).max(limits.historyPage), next: z.number().int().min(0).optional(),
  }),
  /** Sent only to subscribers of the recording view. Previously listed items and pending transfers are invalidated. */
  message('recording_access', { allowed: z.boolean() }),
  message('error', { id: requestId.optional(), error: errorBody }),
  message('lock_state', { state: lockStateSchema }),
  message('pong', { t: z.number() }),
  message('rtc', rtcBody('offer')),
  message('names', { talkgroups: z.array(nameEntry).max(maxSharedNames) }),
  message('audible', {
    delayMs: z.number().int().min(0).max(maxDelaySeconds * 1000),
    calls: z.array(audibleCall).max(limits.audibleCalls),
    /** For a role without Encryption metadata: how many encrypted calls with a key applied are audible. Nothing identifies them. */
    encrypted: z.number().int().min(1).max(limits.audibleCalls).optional(),
  }),
  /** The state of the receiver this client is served by. Sent on change and every few seconds, so the age of the last decode stays current. */
  message('health', {
    receiver: z.strictObject({ id: receiverId, name: text(64) }),
    up: z.boolean(), input: z.enum(inputKinds),
    recovery: z.enum(usbRecoveryStates).optional(),
    lastDecodeAgoMs: z.number().int().min(0).max(31 * 86_400_000).optional(),
    /** The host tab is hidden and its timers are being throttled, so audio and data may stall. */
    throttled: z.boolean().optional(),
    controls: z.strictObject({
      gainPpm: z.boolean().optional(),
      standard: z.literal(false).optional(),
      session: z.strictObject({
        armed: z.boolean(), busy: z.boolean(), iq: z.boolean(), mode: text(32).optional(),
        idle: z.boolean().optional(),
        modes: z.array(text(32)).max(32).optional(),
        simultaneous: z.strictObject({ enabled: z.boolean(), active: z.boolean() }).optional(),
      }).optional(),
    }).optional(),
  }),
  /** The current receiver and selection, ordered ahead of the new receiver's data on the reliable channel. */
  message('receivers', { current: receiverId, selection: selection.optional(), list: z.array(receiverEntry).max(maxReceivers) }),
]);
export type HostMessage = z.infer<typeof hostMessageSchema>;

export type Decoded<T> = { ok: true; message: T } | { ok: false; error: { code: ErrorCode; message: string } };
const fail = (code: ErrorCode, message: string): Decoded<never> => ({ ok: false, error: { code, message } });

function decode<T>(schema: z.ZodType<T>, raw: unknown, maxBytes: number): Decoded<T> {
  if (typeof raw !== 'string') return fail('bad_message', 'text frames only');
  // UTF-8 is never shorter than the UTF-16 length, so the cheap test comes first.
  if (raw.length > maxBytes || utf8Length(raw) > maxBytes) return fail('too_large', 'message too large');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return fail('bad_message', 'not JSON'); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail('bad_message', 'not an object');
  if ((value as { v?: unknown }).v !== PROTOCOL_VERSION) return fail('unsupported_version', `Unsupported remote protocol version (expected v${PROTOCOL_VERSION})`);
  const parsed = schema.safeParse(value);
  return parsed.success ? { ok: true, message: parsed.data } : fail('bad_message', 'invalid message');
}

export const decodeClientMessage = (raw: unknown) => decode(clientMessageSchema, raw, limits.reliableBytes);
export const decodeHostMessage = (raw: unknown, channel: 'reliable' | 'spectrum' = 'reliable') =>
  decode(hostMessageSchema, raw, channel === 'reliable' ? limits.reliableBytes : limits.spectrumBytes);

/** Serializes a message and refuses one the receiver would reject for size. */
export function encodeMessage(value: ClientMessage | HostMessage, channel: 'reliable' | 'spectrum' = 'reliable'): string {
  const out = JSON.stringify(value);
  if (utf8Length(out) > (channel === 'reliable' ? limits.reliableBytes : limits.spectrumBytes)) throw new RangeError('message too large');
  return out;
}

export const envelope = <T extends ClientMessage['type'] | HostMessage['type']>(type: T) => ({ v: PROTOCOL_VERSION, type }) as const;
