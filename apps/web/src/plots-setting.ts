// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react';

export const plotsKey = 'dsdweb.plots';

export function loadPlots() {
  try { return localStorage.getItem(plotsKey) !== 'off'; } catch { return true; }
}

/** Whether the signal plots are drawn and captured. Saved in this browser; on by default. */
export function usePlotsSetting() {
  const [enabled, setEnabled] = useState(loadPlots);
  useEffect(() => {
    try { localStorage.setItem(plotsKey, enabled ? 'on' : 'off'); } catch { /* Storage may be disabled. */ }
  }, [enabled]);
  return [enabled, setEnabled] as const;
}
