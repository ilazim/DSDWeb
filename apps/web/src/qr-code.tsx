// SPDX-License-Identifier: GPL-3.0-or-later
import qrcode from 'qrcode-generator';
import { useMemo } from 'react';

/** Builds the QR matrix locally, or undefined when the text is too long for one code. */
export function qrModules(text: string): boolean[][] | undefined {
  try {
    const qr = qrcode(0, 'L');
    qr.addData(text, 'Byte');
    qr.make();
    const count = qr.getModuleCount();
    return Array.from({ length: count }, (_, row) => Array.from({ length: count }, (_, column) => qr.isDark(row, column)));
  } catch { return undefined; }
}

export function QrCode({ text, label }: { text: string; label: string }) {
  const modules = useMemo(() => qrModules(text), [text]);
  if (!modules) return <p className="note">Too long for a QR code. Use the text.</p>;
  const quiet = 3;
  const size = modules.length + quiet * 2;
  const path = modules.flatMap((row, y) => row.flatMap((dark, x) => dark ? [`M${x + quiet} ${y + quiet}h1v1h-1z`] : [])).join('');
  return (
    <svg className="qr" role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
