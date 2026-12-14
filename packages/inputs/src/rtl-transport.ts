// SPDX-License-Identifier: GPL-3.0-or-later
import type { InputRing } from '@dsdweb/shared';

// Matches rtl_web_transport.h. The command producer is the engine, the IQ producer the USB worker.
export const rtlSlot = { iqRead: 0, iqWrite: 1, cmdRead: 2, cmdWrite: 3, state: 4, wake: 5, rate: 9 } as const;
const iqCapacity = 1 << 20;
const commandCapacity = 1024;

export function rtlTransport({ memory, pointer }: InputRing) {
  const header = new Int32Array(memory, pointer, 10);
  const iq = new Uint8Array(memory, pointer + header.byteLength, iqCapacity);
  const commands = new Uint8Array(memory, iq.byteOffset + iqCapacity, commandCapacity);
  const load = (slot: number) => Atomics.load(header, slot) >>> 0;
  const wake = () => { Atomics.add(header, rtlSlot.wake, 1); Atomics.notify(header, rtlSlot.wake); };
  const word = new DataView(new ArrayBuffer(5));

  return {
    get running() { return load(rtlSlot.state) === 1; },
    get queuedBytes() { return (load(rtlSlot.iqWrite) - load(rtlSlot.iqRead)) >>> 0; },
    ready(rate: number) {
      Atomics.store(header, rtlSlot.rate, rate);
      return Atomics.compareExchange(header, rtlSlot.state, 0, 1) === 0;
    },
    close() { Atomics.store(header, rtlSlot.state, 2); wake(); },
    write(bytes: Uint8Array) {
      const write = load(rtlSlot.iqWrite);
      if (bytes.length > iqCapacity - ((write - load(rtlSlot.iqRead)) >>> 0)) return false;
      const offset = write % iqCapacity;
      const first = Math.min(bytes.length, iqCapacity - offset);
      iq.set(bytes.subarray(0, first), offset);
      iq.set(bytes.subarray(first), 0);
      Atomics.store(header, rtlSlot.iqWrite, write + bytes.length);
      wake();
      return true;
    },
    command() {
      const read = load(rtlSlot.cmdRead);
      if (((load(rtlSlot.cmdWrite) - read) >>> 0) < 5) return undefined;
      for (let i = 0; i < 5; i++) word.setUint8(i, commands[(read + i) % commandCapacity]);
      Atomics.store(header, rtlSlot.cmdRead, read + 5);
      wake();
      const code = word.getUint8(0);
      return { code, value: code === 4 || code === 5 ? word.getInt32(1) : word.getUint32(1) };
    },
  };
}
