// SPDX-License-Identifier: GPL-3.0-or-later
/// <reference types="w3c-web-usb" />
import { RTL2832U } from '@jtarrio/webrtlsdr/rtlsdr.js';

export const rtlFilter = { vendorId: 0x0bda, productId: 0x2838 };
export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function usbApi() {
  const usb = (globalThis.navigator as (Navigator & { usb?: USB }) | undefined)?.usb;
  if (!usb) throw new Error('WebUSB is unavailable in this browser');
  return usb;
}

export function describeUsbError(error: unknown): string {
  return error instanceof Error && error.cause
    ? `${error} caused by ${describeUsbError(error.cause)}` : String(error);
}

export function retryableControlError(error: unknown) {
  return error === -9 || (error as { code?: number } | null)?.code === -9
    || /(?:\b(?:error(?: code)?|code)\s*[:=]?\s*|^)-9\b|NetworkError.*controlTransferOut.*transfer error/i.test(describeUsbError(error));
}

export type UsbControlFault = 'stall' | 'babble' | 'network-error' | 'pipe-error' | 'other';
export type UsbControlFailure = { direction: 'in' | 'out'; fault: UsbControlFault; retry: 'transfer' | 'driver' | 'none' };

export function usbControlFault(error: unknown): UsbControlFault {
  const description = describeUsbError(error);
  if (/(?:^|\bstatus=)stall\b/i.test(description)) return 'stall';
  if (/(?:^|\bstatus=)babble\b/i.test(description)) return 'babble';
  if (/\bNetworkError\b/.test(description)) return 'network-error';
  if (retryableControlError(error)) return 'pipe-error';
  return 'other';
}

export interface OpenRadio {
  radio: Pick<RTL2832U, 'setSampleRate' | 'setFrequencyCorrection' | 'setGain' | 'setCenterFrequency'
    | 'setDirectSamplingMethod' | 'enableBiasTee' | 'resetBuffer' | 'close'>;
  tuner: string;
  setDigitalAgc(on: boolean): Promise<void>;
}

export async function openRadio(device: USBDevice, onControlFailure?: (failure: UsbControlFailure) => void): Promise<OpenRadio> {
  // Short register transactions are safe to retry. A failed retune can still need a full handle reopen.
  const wrapped = new Proxy(device, {
    get(target, name) {
      const method = Reflect.get(target, name, target);
      if (name !== 'controlTransferIn' && name !== 'controlTransferOut') {
        return typeof method === 'function' ? method.bind(target) : method;
      }
      return async (...args: unknown[]) => {
        const direction = name === 'controlTransferIn' ? 'in' : 'out';
        for (let attempt = 0; ; attempt++) {
          try {
            const result = await method.apply(target, args) as USBInTransferResult | USBOutTransferResult;
            if (result.status !== 'ok') {
              // WebRTLSDR retries stall results itself; the wrapper only retries thrown NetworkErrors.
              onControlFailure?.({ direction, fault: usbControlFault(result.status), retry: result.status === 'stall' ? 'driver' : 'none' });
            }
            return result;
          } catch (error) {
            const retry = error instanceof Error && error.name === 'NetworkError' && attempt < 4;
            onControlFailure?.({ direction, fault: usbControlFault(error), retry: retry ? 'transfer' : 'none' });
            if (!retry) throw error;
            await sleep(5 * (attempt + 1));
          }
        }
      };
    },
  });
  try {
    await device.open();
    const radio = await RTL2832U.open(wrapped);
    // webrtlsdr 3.0.7 has no public overlapped-read API or digital AGC setter.
    const { tuner, com } = radio as unknown as {
      tuner: { constructor: { name: string } };
      com: { setDemodReg(page: number, address: number, value: number, length: number): Promise<void> };
    };
    return { radio, tuner: tuner.constructor.name, setDigitalAgc: (on: boolean) =>
      com.setDemodReg(0, 0x19, on ? 0x25 : 0x05, 1) };
  } catch (error) {
    if (device.opened) await device.close();
    throw error;
  }
}

export function createBulkReader(device: Pick<USBDevice, 'transferIn'>) {
  const pending: Promise<USBInTransferResult | Error>[] = [];
  return {
    async read() {
      while (pending.length < 8) {
        pending.push(device.transferIn(1, 32768).catch(error => new Error(describeUsbError(error), { cause: error })));
      }
      const transfer = await pending.shift()!;
      if (transfer instanceof Error) throw transfer;
      if (transfer.status !== 'ok' || !transfer.data) throw new Error(`USB sample transfer: ${transfer.status}`);
      const { buffer, byteOffset, byteLength } = transfer.data;
      if (byteLength % 2) throw new Error('USB transfer ended with an incomplete I/Q pair');
      return new Uint8Array(buffer, byteOffset, byteLength);
    },
    async drain() { return Promise.all(pending.splice(0)); },
  };
}
