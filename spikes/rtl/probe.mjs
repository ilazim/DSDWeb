import { RTL2832U_Provider } from '@jtarrio/webrtlsdr/rtlsdr.js';

export const filter = { vendorId: 0x0bda, productId: 0x2838 };
export const settings = { frequency: 390_450_000, ppm: 46, gain: 28 };

export async function configureRadio(rtl, requestedRate) {
  const rate = await rtl.setSampleRate(requestedRate);
  await rtl.setFrequencyCorrection(settings.ppm);
  const frequency = await rtl.setCenterFrequency(settings.frequency);
  await rtl.setGain(settings.gain);
  return { rate, frequency, gain: rtl.getGain(), ppm: rtl.getFrequencyCorrection() };
}

export function matches(device) {
  return device.vendorId === filter.vendorId && device.productId === filter.productId;
}

export async function openRadio(usb) {
  const device = (await usb.getDevices()).find(matches);
  if (!device) throw new Error('No granted RTL2838 device');
  // WinUSB occasionally rejects a vendor control transfer on this dongle.
  // Retry those short register transactions only, never the sample stream.
  const wrapped = new Proxy(device, {
    get(target, name) {
      const member = Reflect.get(target, name, target);
      if (name !== 'controlTransferIn' && name !== 'controlTransferOut') {
        return typeof member === 'function' ? member.bind(target) : member;
      }
      return async (...args) => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await member.apply(target, args);
          } catch (error) {
            if (error.name !== 'NetworkError' || attempt >= 4) throw error;
            await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)));
          }
        }
      };
    },
  });
  const provider = new RTL2832U_Provider({ webusb: { requestDevice: async () => wrapped } });
  try {
    return { rtl: await provider.get(), serial: device.serialNumber };
  } catch (error) {
    const warning = await releaseUsb(device);
    if (warning) throw new Error(`USB initialization cleanup: ${warning}`, { cause: error });
    throw error;
  }
}

export function describeError(error) {
  return error.cause ? `${error} caused by ${describeError(error.cause)}` : String(error);
}

async function releaseUsb(device) {
  const warnings = [];
  if (device.opened) {
    if (device.configuration?.interfaces.find(iface => iface.interfaceNumber === 0)?.claimed) {
      try {
        await device.releaseInterface(0);
      } catch (error) {
        warnings.push(`interface release: ${describeError(error)}`);
      }
    }
    try {
      await device.close();
    } catch (error) {
      warnings.push(`USB close: ${describeError(error)}`);
    }
  }
  return warnings.join('; ') || null;
}

export async function closeRadio(rtl) {
  // The library's close() stops at a tuner write failure, before interface release.
  let tunerWarning;
  try {
    await rtl.tuner.close();
  } catch (error) {
    tunerWarning = `tuner power-down: ${describeError(error)}`;
  }
  const usbWarning = await releaseUsb(rtl.com.device);
  return [tunerWarning, usbWarning].filter(Boolean).join('; ') || null;
}

export async function probe(usb) {
  const { rtl, serial } = await openRadio(usb);
  try {
    const applied = await configureRadio(rtl, 1_024_000);
    await rtl.resetBuffer();
    const { data } = await rtl.readSamples(65_536);
    const bytes = new Uint8Array(data);
    return { serial, tuner: rtl.tuner.constructor.name, ...applied,
      bytes: bytes.length, byteValues: new Set(bytes).size };
  } finally {
    await closeRadio(rtl);
  }
}
