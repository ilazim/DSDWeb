// SPDX-License-Identifier: GPL-3.0-or-later
import type { EngineAudio } from '@dsdweb/engine';
import { useEffect, useRef } from 'react';
import { Readout } from './ui';

const shortcuts: [string, string][] = [
  ['Space', 'Start / stop (or connect the selected input)'], ['M', 'Toggle mute'],
  ['+ / −', 'Change volume by 5%'], ['H', 'Hold the first active group call'],
  ['S', 'Skip the first active group call'], ['?', 'Show keyboard shortcuts'],
];

export function Shortcuts({ audio }: { audio: EngineAudio }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const show = () => dialog.current?.showModal();
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (dialog.current?.open || event.defaultPrevented || event.repeat || event.ctrlKey || event.altKey || event.metaKey
        || event.target instanceof HTMLElement && event.target.closest('input, textarea, select, button, summary, audio, a, [contenteditable]')) return;
      switch (event.key.toLowerCase()) {
        case '?': show(); break;
        case 'm': audio.muted = !audio.muted; break;
        case '=': case '+': audio.volume = Math.min(1, audio.volume + 0.05); break;
        case '-': audio.volume = Math.max(0, audio.volume - 0.05); break;
        case ' ': {
          const source = document.getElementById('source-title')?.closest('section');
          (source?.querySelector<HTMLButtonElement>('[data-stop]:enabled')
            ?? source?.querySelector<HTMLButtonElement>('button[type="submit"]:enabled'))?.click();
          break;
        }
        case 'h': document.querySelector<HTMLButtonElement>('[data-call-action="Hold"]:enabled')?.click(); break;
        case 's': document.querySelector<HTMLButtonElement>('[data-call-action="Skip"]:enabled')?.click(); break;
        default: return;
      }
      event.preventDefault();
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [audio]);
  return <>
    <button type="button" className="cell" onClick={show} aria-label="Keyboard shortcuts" title="Keyboard shortcuts">?</button>
    <dialog className="dialog" ref={dialog} aria-labelledby="shortcut-title">
      <div className="head"><h2 id="shortcut-title">Keyboard shortcuts</h2></div>
      <Readout items={shortcuts} />
      <form method="dialog" className="btns single"><button className="btn" autoFocus>Close</button></form>
    </dialog>
  </>;
}
