// SPDX-License-Identifier: GPL-3.0-or-later
import type { BridgeSource, BridgeSourceOptions, InputRing, RtlSdrSettings } from '@dsdweb/shared';
import { rtlTransport } from './rtl-transport';

export const defaultBridgeUrl = 'ws://127.0.0.1:8765/bridge';
const defaultSettings: RtlSdrSettings = {
  frequencyHz: 100_000_000, gainDb: null, ppm: 0, biasTee: false, sampleRate: 1_024_000, autoPpm: false,
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function pcmTransport({ memory, pointer }: InputRing) {
  const header = new Int32Array(memory, pointer, 8);
  const samples = new Int16Array(memory, pointer + header.byteLength, 32768);
  const wake = () => { Atomics.add(header, 3, 1); Atomics.notify(header, 3); };
  Atomics.store(header, 2, 1);
  return {
    write(bytes: Uint8Array) {
      const write = Atomics.load(header, 1);
      const count = Math.min(samples.length - ((write - Atomics.load(header, 0)) >>> 0), bytes.length / 2);
      const pcm = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < count; i++) samples[(write + i) & (samples.length - 1)] = pcm.getInt16(i * 2, true);
      Atomics.store(header, 1, write + count);
      wake();
      return count * 2;
    },
    close() { Atomics.store(header, 2, 2); wake(); },
  };
}

function rigctlTransport(memory: SharedArrayBuffer, pointer: number) {
  // Matches the wasm rigctl mailbox: state, wake, request size, reply size, read offset.
  const header = new Int32Array(memory, pointer, 5);
  const request = new Uint8Array(memory, pointer + header.byteLength, 256);
  const reply = new Uint8Array(memory, request.byteOffset + request.byteLength, 256);
  let pending = false;
  const wake = () => { Atomics.add(header, 1, 1); Atomics.notify(header, 1); };
  Atomics.store(header, 0, 1);
  return {
    command() {
      const size = Atomics.load(header, 2);
      if (!size || pending) return undefined;
      pending = true;
      return decoder.decode(request.slice(0, size));
    },
    complete(text: string) {
      const data = encoder.encode(text);
      if (!pending || !data.length || data.length > reply.length) throw new Error('Invalid rigctl reply');
      reply.set(data);
      Atomics.store(header, 3, data.length);
      Atomics.store(header, 2, 0);
      pending = false;
      wake();
    },
    close() { Atomics.store(header, 0, 2); wake(); },
  };
}

/** A paired, single-use bridge connection. Call close after stopping the engine. */
export class BridgeInput implements BridgeSource {
  readonly kind = 'bridge';
  #error?: string;
  #dispose?: () => void;
  #command?: (name: string, value: number) => Promise<void>;
  #bytesRead = 0;
  #bytesDropped = 0;
  #centerFrequencyHz?: number;

  private constructor(private readonly ws: WebSocket, readonly options: BridgeSourceOptions) {
    ws.onclose = event => { this.#error = event.reason || 'Network bridge disconnected'; };
  }

  static connect(token: string, options: { url?: string; settings?: Partial<RtlSdrSettings> } = {}) {
    const url = new URL(options.url ?? defaultBridgeUrl);
    if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || url.pathname !== '/bridge'
        || url.search || url.hash || url.username || url.password) {
      throw new Error('Use the ws://127.0.0.1 bridge URL printed in the console');
    }
    token = token.trim();
    if (!/^[A-Za-z0-9_-]{32}$/.test(token)) throw new Error('Enter the pairing token printed by the bridge');
    const settings = { ...defaultSettings, ...options.settings };
    if (!Number.isInteger(settings.frequencyHz) || settings.frequencyHz < 100_000 || settings.frequencyHz > 1_766_000_000
        || (settings.gainDb !== null && (!Number.isInteger(settings.gainDb) || settings.gainDb < 1 || settings.gainDb > 49))
        || !Number.isInteger(settings.ppm) || Math.abs(settings.ppm) > 300
        || typeof settings.autoPpm !== 'boolean' || !Number.isInteger(settings.sampleRate) || settings.sampleRate < 1_024_000 || settings.sampleRate > 2_400_000) {
      throw new Error('Invalid network radio settings');
    }
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    return new Promise<BridgeInput>((resolve, reject) => {
      const fail = (message: string) => {
        clearTimeout(timer);
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        ws.close();
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail('Network bridge pairing timed out'), 10_000);
      ws.onopen = () => { ws.send(token); token = ''; };
      ws.onerror = () => fail('Cannot reach the network bridge. Check the URL, allowed origin and browser permission.');
      ws.onclose = event => fail(event.reason || 'Network bridge pairing failed');
      ws.onmessage = ({ data }) => {
        const source = data === 'paired:rtl-tcp:false' ? { mode: 'rtl-tcp', settings } as const
          : data === 'paired:pcm:true' || data === 'paired:pcm:false' ? { mode: 'pcm', rigctl: data.endsWith('true') } as const : undefined;
        if (!source) { fail('Invalid network bridge handshake'); return; }
        clearTimeout(timer);
        ws.onopen = ws.onmessage = ws.onerror = null;
        resolve(new BridgeInput(ws, source));
      };
    });
  }

  get error() { return this.#error; }
  get tunable() { return this.options.mode === 'rtl-tcp' || this.options.rigctl; }
  get status() { return { bytesRead: this.#bytesRead, bytesDropped: this.#bytesDropped, centerFrequencyHz: this.#centerFrequencyHz }; }

  async setFrequency(hz: number) {
    if (!this.#command || !this.tunable) throw new Error('The bridge has no active tuner');
    if (!Number.isInteger(hz) || hz < 100_000 || hz > 1_766_000_000) throw new RangeError('Invalid frequency');
    await this.#command(this.options.mode === 'rtl-tcp' ? 'rtl_set_freq' : 'manual_tune', hz);
  }

  async setAutoPpm(on: boolean) {
    if (!this.#command || this.options.mode !== 'rtl-tcp') throw new Error('The bridge has no active tuner');
    await this.#command('rtl_set_auto_ppm', on ? 1 : 0);
    (this.options.settings as RtlSdrSettings).autoPpm = on;
  }

  async setPpm(value: number) {
    const command = this.#command;
    if (!command || this.options.mode !== 'rtl-tcp') throw new Error('The bridge has no active tuner');
    if (!Number.isInteger(value) || Math.abs(value) > 300) throw new RangeError('Invalid PPM');
    if (this.options.settings.autoPpm) await this.setAutoPpm(false);
    await command('rtl_set_ppm', value);
    (this.options.settings as RtlSdrSettings).ppm = value;
  }

  setGain(db: number | null) {
    if (!this.#command || this.options.mode !== 'rtl-tcp' || this.ws.readyState !== WebSocket.OPEN || this.ws.bufferedAmount > 8192) {
      throw new Error('The bridge has no active tuner');
    }
    if (db !== null && (!Number.isInteger(db) || db < 1 || db > 49)) throw new RangeError('Invalid gain');
    // rtl_set_gain would reopen the decoder's single-use browser transport. Apply the two rtl_tcp gain controls in place.
    const send = (code: number, value: number) => {
      const packet = new DataView(new ArrayBuffer(5));
      packet.setUint8(0, code);
      packet.setUint32(1, value);
      this.ws.send(packet);
    };
    send(3, db === null ? 0 : 1);
    if (db !== null) send(4, db * 10);
    (this.options.settings as RtlSdrSettings).gainDb = db;
  }

  async attach(ring: InputRing, command: (name: string, value: number) => Promise<void>) {
    const ws = this.ws;
    if (this.#dispose || ws.readyState !== WebSocket.OPEN) throw new Error(this.#error ?? 'Bridge is not available for a new session');
    const rtl = this.options.mode === 'rtl-tcp' ? rtlTransport(ring) : undefined;
    const pcm = !rtl ? pcmTransport(ring) : undefined;
    const rig = ring.rigctlPointer === undefined ? undefined : rigctlTransport(ring.memory, ring.rigctlPointer);
    if (this.options.mode === 'rtl-tcp' && !rtl?.ready(this.options.settings.sampleRate)) {
      throw new Error('Network radio ring is not ready');
    }
    this.#command = command;

    return new Promise<void>((resolve, reject) => {
      let streaming = false;
      let header = !!rtl;
      const close = (error?: string) => {
        clearTimeout(deadline);
        clearInterval(poll);
        ws.onclose = ws.onmessage = ws.onerror = null;
        this.#dispose = undefined;
        this.#command = undefined;
        if (error) this.#error = error;
        rtl?.close();
        pcm?.close();
        rig?.close();
        ws.close();
        reject(new Error(error ?? 'Network bridge stopped'));
      };
      const deadline = setTimeout(() => close('Network bridge did not start streaming'), 10_000);
      const poll = setInterval(() => {
        if (!streaming) return;
        try {
          if (ws.bufferedAmount > 8192) throw new Error('Network bridge control queue is full');
          let next;
          while ((next = rtl?.command())) {
            const packet = new DataView(new ArrayBuffer(5));
            packet.setUint8(0, next.code);
            packet.setUint32(1, next.value);
            ws.send(packet);
            if (next.code === 1) this.#centerFrequencyHz = next.value;
          }
          const request = rig?.command();
          if (request) ws.send(request);
        } catch (error) { close(String(error)); }
      }, 4);
      this.#dispose = close;
      ws.onclose = event => close(event.reason || 'Network bridge disconnected');
      ws.onerror = () => close('Network bridge connection lost');
      ws.onmessage = ({ data }) => {
        try {
          if (!streaming && data === 'stream') {
            streaming = true;
            clearTimeout(deadline);
            resolve();
          } else if (streaming && typeof data === 'string' && rig) {
            rig.complete(data);
          } else if (streaming && data instanceof ArrayBuffer && data.byteLength > 0 && data.byteLength % 2 === 0) {
            const bytes = new Uint8Array(data);
            if (header) {
              if (bytes.length !== 12 || decoder.decode(bytes.subarray(0, 4)) !== 'RTL0') throw new Error('Missing RTL0 header');
              header = false;
            } else this.#bytesRead += bytes.length;
            const written = rtl ? (rtl.write(bytes) ? bytes.length : 0) : pcm!.write(bytes);
            this.#bytesDropped += bytes.length - written;
          } else throw new Error('Invalid network bridge frame');
        } catch (error) { close(String(error)); }
      };
      try { ws.send('start'); } catch (error) { close(String(error)); }
    });
  }

  detach() { this.#dispose?.(); }
  async close() { this.detach(); this.ws.close(); }
}
