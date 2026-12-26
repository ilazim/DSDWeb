// SPDX-License-Identifier: GPL-3.0-or-later

/** Observe native Chromium stats and the app's own audio graph; do not change SDP or playback. */
export function observeHeadlessGuest() {
  const peers: RTCPeerConnection[] = [];
  const analysers: AnalyserNode[] = [];
  let rms = 0;
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(config?: RTCConfiguration) { super(config); peers.push(this); }
  };
  window.AudioContext = class extends AudioContext {
    createAnalyser() { const analyser = super.createAnalyser(); analysers.push(analyser); return analyser; }
  };
  setInterval(() => {
    for (const analyser of analysers) {
      if (analyser.context.state !== 'running') continue;
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      rms = Math.max(rms, Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length));
    }
  }, 20);
  window.headlessGuest = {
    reset() { rms = 0; },
    async metrics() {
      const peer = peers.filter((item) => item.connectionState === 'connected').at(-1);
      const stats = await peer?.getStats();
      const entries = [...(stats?.values() ?? [])];
      const transport = entries.find((row) => row.type === 'transport' && row.selectedCandidatePairId);
      const pair = stats?.get(transport?.selectedCandidatePairId);
      const audio = entries.find((row) => row.type === 'inbound-rtp' && row.kind === 'audio'
        && stats?.get(row.codecId)?.mimeType?.toLowerCase() === 'audio/opus');
      const type = (id: string | undefined) => (id ? stats?.get(id)?.candidateType : undefined) as string | undefined;
      return { rms, packets: Number(audio?.packetsReceived ?? 0), samples: Number(audio?.jitterBufferEmittedCount ?? 0),
        local: type(pair?.localCandidateId), remote: type(pair?.remoteCandidateId), protocol: stats?.get(pair?.localCandidateId)?.protocol as string | undefined,
        connected: !!peer, track: !!peer?.getReceivers().some(({ track }) => track.kind === 'audio') };
    },
  };
}

declare global {
  interface Window {
    headlessGuest: { reset(): void; metrics(): Promise<{ rms: number; packets: number; samples: number; local?: string; remote?: string;
      protocol?: string; connected: boolean; track: boolean }> };
  }
}
