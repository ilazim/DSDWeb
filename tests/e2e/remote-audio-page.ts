// SPDX-License-Identifier: GPL-3.0-or-later
import { createEngine, type EngineExit } from '@dsdweb/engine';
import {
  acceptOffer, bindEngineAudio, builtinRoles, ClientAudio, ClientConnection, createClientOffer, decodeSignal, encodeSignal, generateIdentity,
  HostAudio, HostConnection, ManualSignaling, type Identity, type Playing, type Role,
} from '../../packages/remote/src/index';

const engine = createEngine({ moduleUrl: '/packages/engine/dist/browser/dsd-neo.mjs' });
const audio = new HostAudio();
let hostIdentity: Identity;
const members = new Map<string, Role>();
const connections: HostConnection[] = [];

async function fetchBytes(path: string) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

const host = {
  async init() {
    hostIdentity = await generateIdentity();
    return hostIdentity.publicKey;
  },
  addMember(clientKey: string, role: Role) { members.set(clientKey, role); },
  async accept(offerCode: string) {
    const signaling = new ManualSignaling();
    signaling.listen(async (offer) => {
      const { answer, link } = await acceptOffer(offer);
      void link.then((open) => {
        const connection = new HostConnection({
          link: open, identity: hostIdentity,
          authorize: (clientKey) => members.get(clientKey),
          execute: async (command) => ({ cmd: command, status: 'queued' }),
        });
        connections.push(connection);
        audio.attach(connection);
      }, () => undefined);
      return answer;
    });
    return signaling.accept(offerCode);
  },
  /** Replays the P25 voice fixture at real time through the engine and into the per-client mixes. */
  async replay() {
    const base = '/third_party/dsd-neo/tests/fixtures/iq/p25p1_c4fm_vc';
    const [data, sidecar] = await Promise.all([
      fetchBytes(`${base}.iq`), fetchBytes(`${base}.iq.json`).then((bytes) => new TextDecoder().decode(bytes)),
    ]);
    const { onPcm, unbind } = bindEngineAudio(engine, audio);
    let unexit = () => {};
    try {
      const ended = new Promise<EngineExit>((resolve) => { unexit = engine.onExit(resolve); });
      await engine.start({ input: { kind: 'iq', data, sidecar }, mode: 'p25-phase1', replayRate: 'realtime', onPcm });
      const exit = await ended;
      // Let the last frames leave through each client's mix.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return { exit, stats: audio.stats(), tracks: connections.map((connection) => Boolean(connection.peer?.getSenders().some((sender) => sender.track))) };
    } finally { unexit(); unbind(); await engine.stop(); }
  },
  state: () => ({ clients: audio.clients, stats: audio.stats() }),
};

let clientIdentity: Identity;
let connection: ClientConnection | undefined;
let playback: ClientAudio | undefined;
const seen = { maxRms: 0, samples: 0, loud: 0, playing: [] as Playing[] };

const client = {
  async init() {
    clientIdentity = await generateIdentity();
    return clientIdentity.publicKey;
  },
  async createOffer() {
    const pending = await createClientOffer();
    (window as unknown as { pending?: typeof pending }).pending = pending;
    return encodeSignal(pending.offer);
  },
  async finish(answerCode: string, pinnedHostKey: string) {
    const pending = (window as unknown as { pending: Awaited<ReturnType<typeof createClientOffer>> }).pending;
    const link = await pending.complete(await decodeSignal(answerCode));
    connection = new ClientConnection({ link, identity: clientIdentity, pinnedHostKey, name: 'audio test' });
    playback = new ClientAudio(connection);
    playback.onPlaying((playing) => seen.playing.push(playing));
    setInterval(() => {
      const rms = playback!.level();
      seen.samples++;
      seen.maxRms = Math.max(seen.maxRms, rms);
      if (rms > 0.005) seen.loud++;
    }, 20);
    const session = await connection.connect();
    return { role: session.role };
  },
  /** Playwright's click is a user gesture, which the AudioContext needs. */
  async resume() { await playback!.resume(); return playback!.state; },
  setVolume(volume: number, muted: boolean) { playback!.volume = volume; playback!.muted = muted; },
  seen: () => ({ ...seen, hasTrack: playback?.hasTrack ?? false }),
  stats: () => playback!.stats(),
  receivers: () => connection?.peer?.getReceivers().filter((receiver) => receiver.track.kind === 'audio').length ?? 0,
  transceivers: () => connection?.peer?.getTransceivers().map((transceiver) => ({ kind: transceiver.receiver.track.kind, direction: transceiver.currentDirection })) ?? [],
};

Object.assign(window, { audioHost: host, audioClient: client, builtinRoles });
declare global {
  interface Window { audioHost: typeof host; audioClient: typeof client }
}
