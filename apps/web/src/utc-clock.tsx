// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react';

const pad = (value: number) => String(value).padStart(2, '0');

export const formatUtc = (date: Date) => `${date.toISOString().slice(11, 19)}Z`;

export function formatLocal(date: Date) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function zoneAbbreviation(date: Date) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(date)
      .find((part) => part.type === 'timeZoneName')?.value ?? '';
  } catch { return ''; }
}

export function UtcClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  const zone = zoneAbbreviation(now);
  return (
    <span className="cell clocks">
      <time aria-label="UTC time" dateTime={now.toISOString()}>UTC <b>{formatUtc(now)}</b></time>
      <span aria-hidden="true">·</span>
      <time aria-label="Local time">LOCAL <b>{formatLocal(now)}</b>{zone && <span className="zone"> {zone}</span>}</time>
    </span>
  );
}
