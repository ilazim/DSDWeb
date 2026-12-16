// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import { toBase64Url } from './encoding';
import { filterHistoryItem } from './filter';
import { hasPermission, type Role } from './permissions';
import type { ErrorCode } from './protocol';

export const maxRecordingBytes = 64 * 1024 * 1024;
export const recordingChunkBytes = 24 * 1024;
export const recordingBufferLimit = 256 * 1024;
export const recordingIdleMs = 15_000;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const bytes = z.number().int().min(1).max(maxRecordingBytes);
export const recordingMetadataSchema = z.strictObject({
  id, bytes, start: z.number().int().nonnegative(), enc: z.boolean(),
  tg_id: z.number().int().min(1).max(0xffffff).optional(),
  protocol_label: z.string().max(32).optional(),
});
export type RecordingMetadata = z.infer<typeof recordingMetadataSchema>;
export type RecordingSource = (id: string, receiver: string) => Promise<{ metadata: RecordingMetadata; file: Blob } | undefined>;

const recordingRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('watch') }),
  z.strictObject({ action: z.literal('open'), recording: id, transfer: id }),
  z.strictObject({ action: z.literal('read'), transfer: id, offset: z.number().int().min(0).max(maxRecordingBytes - 1) }),
  z.strictObject({ action: z.literal('cancel'), transfer: id }),
]);
export const recordingAccess = z.strictObject({ allowed: z.boolean() });
export const recordingOpened = z.strictObject({ bytes });
export const recordingChunk = z.strictObject({
  offset: z.number().int().min(0).max(maxRecordingBytes - 1),
  data: z.string().min(2).max(recordingChunkBytes * 4 / 3).regex(/^[A-Za-z0-9_-]+$/),
});

type Transfer = {
  id: string;
  receiver: string;
  opened?: { metadata: RecordingMetadata; file: Blob };
  next: number;
  pending?: string;
  timer?: ReturnType<typeof setTimeout>;
};

/** Pull-based transfer: one selected receiver, one open file and at most one read per peer. */
export class HostRecordings {
  #watched = false;
  #transfer?: Transfer;
  #working = false;

  constructor(private readonly options: {
    source?: RecordingSource;
    role(): Role | undefined;
    receiver(): string;
    buffered(): number;
    reply(id: string, result?: unknown): void;
    error(id: string, code: ErrorCode, message: string): void;
    reset(allowed: boolean): void;
  }) {}

  get allowed() {
    const role = this.options.role();
    return Boolean(this.options.source && role && hasPermission(role, 'history.recordings'));
  }

  /** Receiver/role changes invalidate both pending data and the client's recording view. */
  reset() {
    this.#drop('denied', 'Recording access changed');
    if (this.#watched) this.options.reset(this.allowed);
  }

  close() { this.#drop(); }

  #drop(code?: ErrorCode, message?: string) {
    const transfer = this.#transfer;
    this.#transfer = undefined;
    clearTimeout(transfer?.timer);
    if (transfer?.pending && code && message) this.options.error(transfer.pending, code, message);
  }

  #idle(transfer: Transfer) {
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => this.#drop('timeout', 'Recording transfer timed out'), recordingIdleMs);
  }

  async request(id: string, params: unknown) {
    const parsed = recordingRequest.safeParse(params);
    const { options } = this;
    if (!parsed.success) return options.error(id, 'invalid_params', 'Invalid recording request');
    const request = parsed.data;
    if (request.action === 'watch') {
      this.#watched = true;
      return options.reply(id, { allowed: this.allowed });
    }
    const active = this.#transfer;
    if (request.action === 'cancel') {
      if (active?.id === request.transfer) this.#drop('closed', 'Recording transfer canceled');
      return options.reply(id);
    }
    if (!this.allowed) return options.error(id, 'denied', 'Recording unavailable');
    if (this.#working) return options.error(id, 'busy', 'A recording request is in progress');
    if (request.action === 'open') {
      if (active) return options.error(id, 'busy', 'A recording transfer is in progress');
      const transfer: Transfer = { id: request.transfer, receiver: options.receiver(), next: 0 };
      this.#transfer = transfer;
      return this.#perform(id, transfer, async () => {
        const found = await options.source!(request.recording, transfer.receiver);
        if (this.#transfer !== transfer) return;
        const metadata = recordingMetadataSchema.safeParse(found?.metadata);
        if (!found || !metadata.success || metadata.data.id !== request.recording || !this.#canRead(transfer, metadata.data)) {
          return this.#drop('denied', 'Recording unavailable');
        }
        if (options.buffered() > recordingBufferLimit) return this.#drop('busy', 'Recording channel is congested');
        if (found.file.size !== metadata.data.bytes) return this.#drop('failed', 'Recording changed');
        transfer.opened = { metadata: metadata.data, file: found.file };
        options.reply(id, { bytes: found.file.size });
      });
    }
    const opened = active?.opened;
    if (!active || !opened || active.id !== request.transfer || active.receiver !== options.receiver()) {
      return options.error(id, 'denied', 'Recording unavailable');
    }
    if (request.offset !== active.next) return options.error(id, 'invalid_params', 'Unexpected recording offset');
    await this.#perform(id, active, async () => {
      if (!this.#canRead(active, opened.metadata)) return this.#drop('denied', 'Recording unavailable');
      const { file } = opened;
      const end = Math.min(active.next + recordingChunkBytes, file.size);
      const buffer = await file.slice(active.next, end).arrayBuffer();
      if (this.#transfer !== active) return;
      if (!this.#canRead(active, opened.metadata)) return this.#drop('denied', 'Recording unavailable');
      if (options.buffered() > recordingBufferLimit) return this.#drop('busy', 'Recording channel is congested');
      if (buffer.byteLength !== end - request.offset) return this.#drop('failed', 'Recording changed');
      active.next = end;
      options.reply(id, { offset: request.offset, data: toBase64Url(new Uint8Array(buffer)) });
      if (end === file.size) this.#drop();
    });
  }

  #canRead(transfer: Transfer, metadata: RecordingMetadata) {
    const role = this.options.role();
    return this.options.receiver() === transfer.receiver && role !== undefined && filterHistoryItem(role, 'recordings', metadata) !== undefined;
  }

  async #perform(id: string, transfer: Transfer, action: () => Promise<void>) {
    transfer.pending = id;
    if (this.options.buffered() > recordingBufferLimit) return this.#drop('busy', 'Recording channel is congested');
    this.#working = true;
    this.#idle(transfer);
    try { await action(); }
    catch { if (this.#transfer === transfer) this.#drop('failed', 'Recording could not be read'); }
    finally {
      this.#working = false;
      transfer.pending = undefined;
      if (this.#transfer === transfer) this.#idle(transfer);
    }
  }
}
