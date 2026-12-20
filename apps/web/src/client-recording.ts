// SPDX-License-Identifier: GPL-3.0-or-later
import type { ClientAudio } from '@dsdweb/remote';
import { writeWav } from './recordings';

const maxBytes = 48 * 1024 * 1024;

export interface ClientRecording { stop(): Promise<string>; readonly bytes: () => number }

/**
 * Records the audio this client receives, before volume and mute, to the device's origin-private storage as a WAV file.
 * Starts only for a role with `audio.record`; the caller checks it, and the file never leaves the device.
 */
export function startClientRecording(audio: ClientAudio, allowed: boolean, onFull: () => void): ClientRecording {
  if (!allowed) throw new Error('Your role cannot record audio.');
  const context = audio.context;
  const node = context.createScriptProcessor(4096, 1, 1);
  const silent = context.createGain();
  silent.gain.value = 0;
  node.connect(silent);
  silent.connect(context.destination);
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  let open = true;
  const untap = audio.tap(node);
  const stop = async () => {
    if (!open) return '';
    open = false;
    untap();
    node.onaudioprocess = null;
    node.disconnect();
    silent.disconnect();
    if (!bytes) return '';
    const name = `remote_${new Date().toISOString().replace(/:/g, '-')}_${crypto.randomUUID().slice(0, 8)}.wav`;
    await writeWav(name, context.sampleRate, bytes, chunks);
    return name;
  };
  node.onaudioprocess = (event) => {
    if (!open) return;
    const input = event.inputBuffer.getChannelData(0);
    const out = new Int16Array(input.length);
    let loud = false;
    for (let i = 0; i < input.length; i++) {
      const value = Math.max(-1, Math.min(1, input[i]!));
      out[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
      if (value) loud = true;
    }
    // Silence before the first sound is not kept.
    if (!bytes && !loud) return;
    if (bytes + out.byteLength > maxBytes) { onFull(); return; }
    chunks.push(new Uint8Array(out.buffer));
    bytes += out.byteLength;
  };
  return { stop, bytes: () => bytes };
}
