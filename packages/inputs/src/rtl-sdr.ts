// SPDX-License-Identifier: GPL-3.0-or-later
import type { InputRing, RtlSdrSettings, RtlSdrSource } from '@dsdweb/shared';
import { closeRing, type RingDescriptor } from '@dsdweb/channelizer/ring';
import { rtlFilter, usbApi } from './rtl-device';
import { closeRadioTransport, type RtlControlDiagnostic, type RtlMessage, type RtlSetting, type RtlStatus, type RtlWorkerStart } from './rtl-runtime';

const defaults: RtlSdrSettings = { frequencyHz: 100_000_000, gainDb: null, ppm: 0, biasTee: false, sampleRate: 1_024_000, autoPpm: false };
const usbOwners = new Set<string | null>();
const closeTimeout = 3000;
const maxControlDiagnostics = 256;

function check(settings: RtlSdrSettings) {
  const { frequencyHz, gainDb, ppm, sampleRate } = settings;
  if (!Number.isInteger(frequencyHz) || frequencyHz <= 0 || frequencyHz > 1_766_000_000
      || (gainDb !== null && (!Number.isInteger(gainDb) || gainDb < 1 || gainDb > 49))
      || !Number.isInteger(ppm) || Math.abs(ppm) > 300
      || typeof settings.autoPpm !== 'boolean'
      || !Number.isInteger(sampleRate) || sampleRate < 1_024_000 || sampleRate > 2_400_000) {
    throw new RangeError('Invalid RTL-SDR settings: use integer Hz, gain 1–49 dB or null, ±300 ppm and 1.024–2.4 MS/s');
  }
}

export class RtlSdrInput implements RtlSdrSource {
  readonly kind = 'rtl-sdr';
  #settings: RtlSdrSettings;
  #worker?: Worker;
  #detach?: () => void;
  #command?: (name: string, value: number) => Promise<void>;
  #closed = Promise.resolve();
  #status?: RtlStatus;
  #controlDiagnostics: RtlControlDiagnostic[] = [];
  #error?: string;
  #nextId = 0;
  #pending = new Map<number, (error?: string) => void>();
  #rawTap?: RingDescriptor<'cu8'>;
  readonly #errors = new Set<(message: string) => void>();

  static async connect(settings?: Partial<RtlSdrSettings>) {
    const device = await usbApi().requestDevice({ filters: [rtlFilter] });
    return new RtlSdrInput(device, settings);
  }

  static async getDevices() {
    return (await usbApi().getDevices()).filter(({ vendorId, productId }) =>
      vendorId === rtlFilter.vendorId && productId === rtlFilter.productId);
  }

  constructor(readonly device: Pick<USBDevice, 'serialNumber'>, settings?: Partial<RtlSdrSettings>,
    private readonly workerFactory = () => new Worker(new URL('./rtl.worker.ts', import.meta.url), { type: 'module' })) {
    this.#settings = { ...defaults, ...settings };
    check(this.#settings);
  }

  get settings(): Readonly<RtlSdrSettings> { return { ...this.#settings }; }
  get status(): Readonly<RtlStatus> | undefined { return this.#status && { ...this.#status }; }
  /** A bounded, sanitized USB operation history for the current receiver run. */
  get controlDiagnostics(): readonly RtlControlDiagnostic[] { return structuredClone(this.#controlDiagnostics); }
  get error() { return this.#error; }

  /** Reuse the selected USB grant and current settings with a fresh attachment. */
  reopen() {
    const input = new RtlSdrInput(this.device, this.#settings, this.workerFactory);
    input.#controlDiagnostics = this.#controlDiagnostics;
    return input;
  }

  onError(handler: (message: string) => void) {
    this.#errors.add(handler);
    return () => { this.#errors.delete(handler); };
  }

  async #set<K extends Exclude<keyof RtlSdrSettings, 'inband' | 'spanCenterHz'>>(key: K, value: RtlSdrSettings[K]) {
    check({ ...this.#settings, [key]: value });
    const worker = this.#worker;
    if (worker && !this.#command) throw new Error('Stop the fixed RTL-SDR capture before changing receiver settings');
    if (key === 'autoPpm') {
      const on = Boolean(value);
      if (worker) {
        if (on) await this.#post(worker, key, on);
        await this.#command!('rtl_set_auto_ppm', on ? 1 : 0);
        if (!on) await this.#post(worker, key, on);
      }
    } else if (worker) {
      if (key === 'sampleRate') throw new Error('Stop the RTL-SDR session before changing its sample rate');
      if (key === 'frequencyHz') await this.#command!('rtl_set_freq', Number(value));
      else {
        await this.#post(worker, key, value);
        if (key === 'ppm' && this.#settings.autoPpm) {
          await this.#command!('rtl_set_auto_ppm', 0).catch(() => undefined);
          this.#settings.autoPpm = false;
        }
      }
    }
    this.#settings[key] = value;
  }

  #post(worker: Worker, key: RtlSetting['key'], value: RtlSetting['value']) {
    return new Promise<void>((resolve, reject) => {
        const id = ++this.#nextId;
        const timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new Error(`RTL-SDR ${key} update timed out`));
        }, 10_000);
        const complete = (error?: string) => {
          clearTimeout(timer);
          this.#pending.delete(id);
          if (error) reject(new Error(error));
          else resolve();
        };
        this.#pending.set(id, complete);
        try { worker.postMessage({ id, key, value } satisfies RtlSetting); }
        catch (error) { complete(String(error)); }
    });
  }

  setFrequency(hz: number) { return this.#set('frequencyHz', hz); }
  setGain(db: number | null) { return this.#set('gainDb', db); }
  setPpm(ppm: number) { return this.#set('ppm', ppm); }
  setBiasTee(on: boolean) { return this.#set('biasTee', on); }
  setAutoPpm(on: boolean) { return this.#set('autoPpm', on); }
  setSampleRate(rate: number) { return this.#set('sampleRate', rate); }

  /** Supply a fresh unrotated CU8 tap for the next attach, before starting the engine. */
  setRawTap(tap: RingDescriptor<'cu8'> | undefined) {
    if (this.#worker) throw new Error('Stop the RTL-SDR session before changing its raw tap');
    this.#rawTap = tap;
  }

  async attach(ring: InputRing, command: (name: string, value: number) => Promise<void>) {
    const rawTap = this.#rawTap;
    this.#rawTap = undefined;
    try { await this.#open({ ...ring, ...this.#startOptions(), rawTap }, command); }
    catch (error) { if (rawTap) closeRing(rawTap); throw error; }
  }

  /** Start the USB worker directly into the unrotated raw tap, without a decoder owning the tuner. */
  startFixedCapture(rawTap: RingDescriptor<'cu8'>) {
    const { frequencyHz, gainDb, biasTee } = this.#settings;
    return this.#open({ ...this.#startOptions(), autoPpm: false, rawTap, fixed: { centerHz: frequencyHz, gainDb, biasTee } });
  }

  #startOptions() {
    const { sampleRate, autoPpm, ppm } = this.#settings;
    return { serialNumber: this.device.serialNumber, sampleRate, autoPpm, ppm };
  }

  async #open(start: RtlWorkerStart, command?: (name: string, value: number) => Promise<void>) {
    if (this.#worker) throw new Error('RTL-SDR is already attached or still closing');
    const { serialNumber, rawTap } = start;
    if (usbOwners.has(serialNumber)) throw new Error('RTL-SDR is already owned by another session');
    const worker = this.workerFactory();
    usbOwners.add(serialNumber);
    this.#worker = worker;
    this.#command = command;
    this.#error = undefined;
    this.#status = undefined;
    let closed!: () => void;
    this.#closed = new Promise<void>(resolve => { closed = resolve; });
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (this.#worker !== worker) return;
        clearTimeout(timer);
        closeRadioTransport(start);
        if (rawTap) closeRing(rawTap);
        worker.terminate();
        usbOwners.delete(serialNumber);
        this.#worker = undefined;
        this.#detach = undefined;
        this.#command = undefined;
        for (const complete of this.#pending.values()) complete('RTL-SDR disconnected');
        reject(new Error(this.#error ?? 'RTL-SDR closed before opening'));
        closed();
      };
      this.#detach = () => {
        closeRadioTransport(start);
        // A disconnected USB device may never complete outstanding transfers.
        timer ??= setTimeout(finish, closeTimeout);
      };
      const fail = (message: string) => {
        if (this.#worker !== worker || this.#error !== undefined) return;
        this.#error = message;
        this.#detach?.();
        reject(new Error(message));
        for (const handler of [...this.#errors]) handler(message);
      };
      worker.onmessage = ({ data }: MessageEvent<RtlMessage>) => {
        if (this.#worker !== worker) return;
        if (data.type === 'ready') resolve();
        if (data.type === 'status') this.#status = data.status;
        if (data.type === 'control-diagnostic') {
          this.#controlDiagnostics.push(data.diagnostic);
          if (this.#controlDiagnostics.length > maxControlDiagnostics) this.#controlDiagnostics.shift();
        }
        if (data.type === 'applied') this.#pending.get(data.id)?.(data.error);
        if (data.type === 'error') fail(data.message);
        if (data.type === 'closed') finish();
      };
      worker.onerror = event => { fail(event.message || 'RTL-SDR worker failed'); finish(); };
      worker.onmessageerror = () => { fail('RTL-SDR worker message could not be decoded'); finish(); };
      try { worker.postMessage(start); }
      catch (error) { fail(String(error)); finish(); }
    });
  }

  detach() {
    this.#detach?.();
  }

  async close() { this.detach(); await this.#closed; }
}
