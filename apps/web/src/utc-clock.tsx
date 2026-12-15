// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react';

const format = (date: Date) => `${date.toISOString().slice(11, 19)}Z`;

export function UtcClock() {
  const [now, setNow] = useState(() => format(new Date()));
  useEffect(() => {
    const timer = setInterval(() => setNow(format(new Date())), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time className="cell" aria-label="UTC time">UTC <b>{now}</b></time>;
}
