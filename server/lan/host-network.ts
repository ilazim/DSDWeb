// SPDX-License-Identifier: GPL-3.0-or-later

import { createPrivateKey, X509Certificate } from 'node:crypto';
import { isIPv4, isIP } from 'node:net';

/** The admin page remains on loopback; only the existing HTTPS bridge needs a LAN address. */
export function httpsOrigin(value: string, loopback = false): URL {
  const url = new URL(value);
  if (url.origin !== value || url.protocol !== 'https:' || url.origin.length > 250
    || (loopback && (url.hostname !== '127.0.0.1' || !url.port))
    || (!loopback && (url.hostname.includes(':') || (isIP(url.hostname) && !privateAddress(url.hostname))))) {
    throw new Error('Use exact HTTPS origins; admin must use 127.0.0.1 and an explicit port.');
  }
  return url;
}

function privateAddress(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return ip === '127.0.0.1' || a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}

export function bridgeAddress(origin: URL, ip: string | undefined, admin: URL): string {
  if (!ip) {
    if (origin.hostname !== '127.0.0.1' || !origin.port) throw new Error('Specify a private LAN bind address.');
    ip = '127.0.0.1';
  }
  if (!privateAddress(ip)) {
    throw new Error('Bind the bridge to an explicit private or loopback address.');
  }
  const port = origin.port || '443';
  if (port === admin.port) throw new Error('Use distinct bridge and admin ports.');
  return `${ip}:${port}`;
}

/** This validates the server identity and key. The client still performs its own chain validation. */
export function checkCertificate(cert: Buffer, key: Buffer, hostname: string) {
  const leaf = new X509Certificate(cert);
  if (Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()
    || !(isIPv4(hostname) ? leaf.checkIP(hostname) : leaf.checkHost(hostname, { subject: 'never' }))
    || !leaf.checkPrivateKey(createPrivateKey(key))) {
    throw new Error('Supply a valid certificate matching the HTTPS origin and its private key.');
  }
  return leaf;
}
