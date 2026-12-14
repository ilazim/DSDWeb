// SPDX-License-Identifier: GPL-3.0-or-later
import { createEngine, createVisualReader, type EngineInput, type VisualReader, type VoiceMode } from '@dsdweb/engine';
import { useEffect, useRef, useState } from 'react';
import { receive, startReceiver, useReceiver } from './receiver-store';

export function useReplay() {
  const [engine] = useState(() => createEngine({ moduleUrl: `${import.meta.env.BASE_URL}engine/dsd-neo.mjs` }));
  const context = useRef<AudioContext>(null);
  const revision = useRef(0);
  const [audioError, setAudioError] = useState('');
  const [visuals, setVisuals] = useState<VisualReader>();

  useEffect(() => {
    const unsubscribe = engine.subscribe(['call', 'system', 'event', 'status'], receive);
    const unstatus = engine.onStatus((status) => {
      if (status === 'running') useReceiver.setState({ phase: 'Decoding' });
    });
    const unexit = engine.onExit(({ code, stopped, error }) => {
      if (stopped) useReceiver.setState({ phase: 'Stopped' });
      else if (code === 0) useReceiver.setState({ phase: 'Replay complete' });
      else useReceiver.setState({ phase: 'Failed', error: error ?? `Decoder exited with code ${code}. Check the recording and decode mode.` });
    });
    return () => {
      revision.current++;
      unsubscribe();
      unstatus();
      unexit();
      void engine.stop();
      engine.audio.detach();
      void context.current?.close();
      context.current = null;
    };
  }, [engine]);

  async function start(read: () => Promise<EngineInput>, mode: VoiceMode) {
    const current = ++revision.current;
    startReceiver();
    setAudioError('');
    setVisuals(undefined);
    if (!globalThis.crossOriginIsolated) {
      useReceiver.setState({ phase: 'Failed', error: 'The decoder needs cross-origin isolation (COOP and COEP headers).' });
      return;
    }
    try {
      // Resume before any file I/O so this runs within the Start button's user gesture.
      try {
        const audioContext = context.current ??= new AudioContext();
        await audioContext.resume();
        if (current !== revision.current) return;
        await engine.audio.attach(audioContext);
      } catch (error) {
        if (current !== revision.current) return;
        setAudioError(`Audio unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (current !== revision.current) return;
      const input = await read();
      if (current !== revision.current) return;
      const reader = input.kind === 'iq' ? createVisualReader() : undefined;
      setVisuals(reader);
      await engine.start({ input, mode, replayRate: 'realtime', visualBuffer: reader?.buffer });
    } catch (error) {
      if (current === revision.current && useReceiver.getState().phase === 'Starting') {
        useReceiver.setState({ phase: 'Failed', error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  async function stop() {
    const current = ++revision.current;
    useReceiver.setState({ phase: 'Stopping' });
    await engine.stop();
    if (current === revision.current) useReceiver.setState({ phase: 'Stopped' });
  }

  return { start, stop, audio: engine.audio, audioError, visuals };
}
