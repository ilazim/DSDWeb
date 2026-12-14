// SPDX-License-Identifier: GPL-3.0-or-later
export function detectInputCapabilities() {
  const nav = globalThis.navigator;
  const userAgent = nav?.userAgent ?? '';
  const brands = (nav as (Navigator & { userAgentData?: { brands: { brand: string }[] } }) | undefined)?.userAgentData?.brands;
  const browser = brands?.some(({ brand }) => brand === 'Microsoft Edge') || /\bEdg\//.test(userAgent) ? 'edge'
    : brands?.some(({ brand }) => brand === 'Google Chrome')
      || (/\b(?:Headless)?Chrome\//.test(userAgent) && !/\b(?:OPR|SamsungBrowser)\//.test(userAgent)) ? 'chrome' : 'other';
  return {
    browser,
    webUsb: Boolean((nav as Navigator & { usb?: unknown } | undefined)?.usb),
    getUserMedia: typeof nav?.mediaDevices?.getUserMedia === 'function',
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
  } as const;
}
