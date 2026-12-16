// SPDX-License-Identifier: GPL-3.0-or-later
import type { CallSlot } from '@dsdweb/shared';

const cap = 64 * 1024 * 1024;
const maxPendingBytes = cap - 44;
type Recording = { name: string; size: number; modified: number };
const directory = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('dsdweb-call-recordings', { create: true });
type FileDirectory = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };

async function entries(dir: FileSystemDirectoryHandle): Promise<Recording[]> {
  const files: Recording[] = [];
  for await (const handle of (dir as FileDirectory).values()) {
    if (handle.kind !== 'file' || !handle.name.endsWith('.wav')) continue;
    const file = await (handle as FileSystemFileHandle).getFile();
    files.push({ name: file.name, size: file.size, modified: file.lastModified });
  }
  return files.sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name));
}

export const listRecordings = async () => entries(await directory());
export const getRecording = async (name: string) => (await (await directory()).getFileHandle(name)).getFile();
export const deleteRecording = (name: string) => navigator.locks.request('dsdweb-call-recordings', async () => (await directory()).removeEntry(name));

export function wavHeader(rate: number, bytes: number) {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const tag = (offset: number, value: string) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
  tag(0, 'RIFF'); view.setUint32(4, 36 + bytes, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, bytes, true);
  return header;
}

type Capture = { call: CallSlot; start: string; rate?: number; bytes: number; chunks: Uint8Array<ArrayBuffer>[] };

async function save(capture: Capture) {
  const { call, rate, bytes, chunks, start } = capture;
  if (!rate || !bytes) return;
  const protocol = call.protocol_label.replace(/[^\w-]/g, '') || 'Voice';
  const name = `${start}_${protocol}_slot${call.slot + 1}_${call.kind === 3 ? 'ID' : 'TG'}${call.tg_id}_src${call.src_id}_${crypto.randomUUID().slice(0, 8)}.wav`;
  await writeWav(name, rate, bytes, chunks);
}

/** Writes 16-bit mono PCM chunks as a WAV file into the recordings directory, dropping the oldest files over the size cap. */
export async function writeWav(name: string, rate: number, bytes: number, chunks: Uint8Array<ArrayBuffer>[]) {
  await navigator.locks.request('dsdweb-call-recordings', async () => {
    const dir = await directory();
    const files = await entries(dir);
    let size = files.reduce((total, file) => total + file.size, bytes + 44);
    while (size > cap && files.length) {
      const oldest = files.pop()!;
      await dir.removeEntry(oldest.name);
      size -= oldest.size;
    }
    try {
      const writer = await (await dir.getFileHandle(name, { create: true })).createWritable();
      try {
        await writer.write(wavHeader(rate, bytes));
        for (const chunk of chunks) await writer.write(chunk);
        await writer.close();
      } catch (error) { await writer.abort().catch(() => {}); throw error; }
    } catch (error) { await dir.removeEntry(name).catch(() => {}); throw error; }
  });
}

export function createCallRecorder(changed: () => void, failed: (error: unknown) => void) {
  const captures = new Map<number | string, Capture>();
  let queue = Promise.resolve();
  let queuedBytes = 0;
  let activeBytes = 0;
  let reportedFull = false;
  let enabled = false;
  function finish(id: number | string) {
    const capture = captures.get(id);
    captures.delete(id);
    if (!capture?.bytes) return;
    activeBytes -= capture.bytes;
    queuedBytes += capture.bytes;
    queue = queue.then(() => save(capture)).then(changed, failed).finally(() => { queuedBytes -= capture.bytes; });
  }

  function calls(slots: CallSlot[]) {
    if (!enabled) return;
    const active = slots.filter((call) => call.state === 2 && !call.enc && (call.tg_id || call.src_id || call.tg_text || call.src_text));
    for (const [slot, capture] of captures) {
      if (typeof slot !== 'number') continue;
      const next = active.find((call) => call.slot === slot);
      if (!next || next.tg_id !== capture.call.tg_id || next.protocol_label !== capture.call.protocol_label
        || (next.src_id && capture.call.src_id && next.src_id !== capture.call.src_id)
        || (!next.tg_id && next.tg_text !== capture.call.tg_text)) finish(slot);
    }
    for (const call of active) {
      const capture = captures.get(call.slot);
      if (capture) capture.call = { ...call, src_id: call.src_id || capture.call.src_id };
      else captures.set(call.slot, { call, start: new Date().toISOString().replace(/:/g, '-'), bytes: 0, chunks: [] });
    }
  }

  function append(capture: Capture, bytes: Uint8Array, sampleRate: number, channels: number, slot: number) {
    const frameBytes = channels * 2;
    const frames = Math.floor(bytes.length / frameBytes);
    const length = Math.min(frames, Math.floor((maxPendingBytes - queuedBytes - activeBytes) / 2)) * 2;
    if (length < frames * 2 && !reportedFull) {
      reportedFull = true;
      failed(new Error('Recording buffer is full. This call may be truncated.'));
    }
    if (!length) return;
    const mono = new Uint8Array(length);
    for (let i = 0; i < length; i += 2) {
      const offset = (i / 2) * frameBytes + slot * 2;
      mono[i] = bytes[offset]; mono[i + 1] = bytes[offset + 1];
    }
    if (!capture.bytes && !mono.some(Boolean)) return;
    capture.rate = sampleRate;
    capture.bytes += length;
    activeBytes += length;
    capture.chunks.push(mono);
  }

  return {
    setEnabled(value: boolean) {
      enabled = value;
      reportedFull = false;
      if (!value) for (const slot of captures.keys()) finish(slot);
    },
    calls,
    taggedPcm(id: string, call: CallSlot, samples: Int16Array) {
      if (!enabled || call.enc !== false) { finish(id); return; }
      const capture = captures.get(id) ?? { call, start: new Date().toISOString().replace(/:/g, '-'), bytes: 0, chunks: [] };
      captures.set(id, capture);
      capture.call = call;
      append(capture, new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), 8_000, 1, 0);
    },
    endCall: (id: string) => finish(id),
    pcm(bytes: Uint8Array, { sampleRate, channels }: { sampleRate: number; channels: number }) {
      for (const [slot, capture] of captures) {
        // The decoder outputs mono for FDMA and interleaved slots for TDMA. A sole FDMA call uses the left channel in Auto.
        if (typeof slot === 'number' && slot < channels) append(capture, bytes, sampleRate, channels, slot);
      }
    },
    end() {
      for (const slot of captures.keys()) finish(slot);
      reportedFull = false;
    },
  };
}
