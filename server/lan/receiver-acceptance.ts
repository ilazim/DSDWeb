// SPDX-License-Identifier: GPL-3.0-or-later

export interface DmrAcceptance {
  source: 'rtl-sdr' | 'iq';
  cc: number;
  tg: number;
  limitMs: number;
}

export function liveWindowMs(value: string | undefined): number {
  if (value !== '60' && value !== '180') throw new Error('Live DMR acceptance requires a 60- or 180-second window.');
  return Number(value) * 1000;
}

export interface ReceiverCounts {
  running: boolean;
  elapsedMs: number;
  ready: boolean;
  down: boolean;
  resets: number;
  globalResets: number;
  retries: number;
  checked: [number, number];
  nonSilent: [number, number];
  afterResetNonSilent: number;
  forcedStop: boolean;
  exitCode: number | null;
  deadlineReaped?: boolean;
}

export class ReceiverAcceptance {
  readonly #started = performance.now();
  readonly scope: DmrAcceptance;
  readonly #counts: ReceiverCounts = { running: true, elapsedMs: 0, ready: false, down: false,
    resets: 0, globalResets: 0, retries: 0, checked: [0, 0], nonSilent: [0, 0], afterResetNonSilent: 0,
    forcedStop: false, exitCode: null };
  #up = false;
  #terminal?: string;

  constructor(scope: DmrAcceptance) { this.scope = scope; }

  observe(frame: Record<string, unknown>) {
    if (this.#terminal !== undefined) throw new Error('Unexpected frame after the final receiver outcome.');
    if (frame.type === 'receiver-terminal') {
      const { version, timeoutSeconds, outcome } = frame;
      if (this.scope.source !== 'rtl-sdr' || Object.keys(frame).length !== 4 || version !== 1
        || timeoutSeconds !== this.scope.limitMs / 1000 || typeof outcome !== 'string'
        || !['deadline-reaped', 'native-exit', 'failed', 'interrupted'].includes(outcome)) {
        throw new Error('Invalid final receiver outcome.');
      }
      this.#terminal = outcome;
      return false; // The terminal record is private to the local supervisor.
    }
    const counts = this.#counts;
    if (frame.type === 'health') {
      this.#up = frame.input === this.scope.source && frame.up === true && !frame.recovery;
      counts.ready ||= this.#up;
      counts.down ||= counts.ready && !this.#up;
      if (frame.recovery === 'retrying') counts.retries++;
    } else if (frame.type === 'clear-pcm-reset') {
      counts.resets++;
      if (frame.slot === undefined) counts.globalResets++;
    } else if (frame.type === 'clear-pcm') {
      const { slot, cc, tg, protocol, verdict, pcm } = frame;
      if (protocol !== 'dmr' || verdict !== 'clear' || cc !== this.scope.cc || tg !== this.scope.tg
        || (slot !== 0 && slot !== 1) || typeof pcm !== 'string' || !/^[0-9a-f]{640}$/.test(pcm)) {
        throw new Error('Out-of-scope DMR audio.');
      }
      if (!this.#up) return true;
      counts.checked[slot]++;
      if (/[1-9a-f]/.test(pcm)) {
        counts.nonSilent[slot]++;
        if (counts.globalResets) counts.afterResetNonSilent++;
      }
    }
    return true;
  }

  finish(exitCode: number | null, forcedStop: boolean, cleaned: boolean) {
    Object.assign(this.#counts, { running: false, elapsedMs: Math.round(performance.now() - this.#started), exitCode, forcedStop });
    if (this.scope.source === 'rtl-sdr') {
      this.#counts.deadlineReaped = cleaned && this.#counts.down && !forcedStop && exitCode === 1 && this.#terminal === 'deadline-reaped';
    }
    return this.#counts.deadlineReaped;
  }

  snapshot(): ReceiverCounts {
    return { ...this.#counts, elapsedMs: this.#counts.running ? Math.round(performance.now() - this.#started) : this.#counts.elapsedMs };
  }
}
