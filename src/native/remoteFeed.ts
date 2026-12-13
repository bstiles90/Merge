// Booth remote: what the console window sends the network page (via the engine).
//
// The console stays the one source of truth. While a booth page is open, this sends a compact
// picture of the mix (remote.state, when it changes) and the meters (remote.meters, 10 times a
// second). A booth page that has entered the PIN moves faders and mutes with OSC-style messages,
// which come back here as 'osc' and go through oscCalls like OSC from Companion.

import { channelMuteReason, busMuteReason } from '../core/mix';
import { isEmptyChannel } from '../core/channels';
import type { ConsoleState } from '../core/types';
import type { LoudnessReading, MeterReading } from '../audio/engine';

export interface RemoteStrip {
  /** OSC address base: /merge/ch/3, /merge/bus/2, /merge/dca/1, /merge/main */
  osc: string;
  /** meter key (ch3, bus2, main); none for DCAs */
  meter?: string;
  name: string;
  color: string;
  /** fader (dB; -Infinity as null in JSON) */
  db: number | null;
  /** Intelligence's ride on top of the fader (dB), when it's riding */
  intel?: number;
  /** muted: by its own button, a mute group or a DCA */
  muted: boolean;
  /** its own mute button */
  mute: boolean;
  solo?: boolean;
  stereo?: boolean;
}

export interface RemoteState {
  showName: string;
  channels: RemoteStrip[];
  buses: RemoteStrip[];
  dcas: RemoteStrip[];
  main: RemoteStrip;
  playing: boolean;
  recording: boolean;
  locked: boolean;
  intel: 'off' | 'watch' | 'ride';
  lineCheck: boolean;
  pluginsBypassed: boolean;
  device?: string;
  sampleRate?: number;
  bufferSize?: number;
}

export interface RemoteMeters {
  /** peak dBFS per strip meter key (rounded), L and R */
  m: Record<string, [number, number]>;
  /** momentary, short-term, integrated LUFS (null = nothing yet) */
  loud: [number | null, number | null, number | null];
  /** DSP load 0..1, late blocks and dropouts in the last second */
  load?: number;
  xruns?: number;
  late?: number;
}

const db = (x: number) => (isFinite(x) ? Math.round(x * 10) / 10 : null);

/** The mix as the booth page shows it (pure). */
export function remoteSnapshot(s: ConsoleState, device?: { name?: string; sampleRate?: number; bufferSize?: number }): RemoteState {
  const linkedRight = new Set(s.stereoLinks.map((l) => l.right));
  const linkedLeft = new Set(s.stereoLinks.map((l) => l.left));
  const off = s.intelMode === 'ride' ? s.intelOffsets ?? {} : {};
  const channels: RemoteStrip[] = s.channels
    .filter((c) => !isEmptyChannel(s, c) && !linkedRight.has(c.id))
    .map((c) => ({
      osc: `/merge/ch/${c.id.replace(/^ch/, '')}`,
      meter: c.id,
      name: c.name,
      color: c.color,
      db: db(c.faderDb),
      ...(off[c.id] ? { intel: Math.round(off[c.id] * 10) / 10 } : {}),
      muted: channelMuteReason(s, c).muted,
      mute: c.mute,
      solo: c.solo,
      stereo: linkedLeft.has(c.id) || c.source.kind === 'input' && (c.source as { deviceChannelR?: number }).deviceChannelR !== undefined,
    }));
  const buses: RemoteStrip[] = s.buses
    .filter((b) => b.created)
    .map((b) => ({
      osc: `/merge/bus/${b.id.replace(/^bus/, '')}`,
      meter: b.id,
      name: b.name,
      color: b.color,
      db: db(b.faderDb),
      ...(off[b.id] ? { intel: Math.round(off[b.id] * 10) / 10 } : {}),
      muted: busMuteReason(s, b).muted,
      mute: b.mute,
      solo: b.solo,
    }));
  const dcas: RemoteStrip[] = s.dcas.map((d, i) => ({ osc: `/merge/dca/${i + 1}`, name: d.name, color: d.color, db: db(d.faderDb), muted: d.mute, mute: d.mute }));
  return {
    showName: s.showName,
    channels,
    buses,
    dcas,
    main: { osc: '/merge/main', meter: 'main', name: 'Main LR', color: '#e6e8eb', db: db(s.main.faderDb), muted: s.main.mute, mute: s.main.mute },
    playing: s.transport.playing,
    recording: s.transport.recording,
    locked: !!s.locked,
    intel: s.intelMode ?? 'off',
    lineCheck: !!s.lineCheckOn,
    pluginsBypassed: !!s.pluginsBypassed,
    ...(device?.name ? { device: device.name } : {}),
    ...(device?.sampleRate ? { sampleRate: device.sampleRate } : {}),
    ...(device?.bufferSize ? { bufferSize: device.bufferSize } : {}),
  };
}

const peakDb = (g: number | undefined) => (g && g > 0 ? Math.max(-90, Math.round(20 * Math.log10(g))) : -90);
const lufs = (x: number) => (isFinite(x) ? Math.round(x * 10) / 10 : null);

/** The meters for the strips the page shows (pure). */
export function remoteMeterFrame(state: RemoteState, meters: Map<string, MeterReading>, loud: LoudnessReading | null): RemoteMeters {
  const m: Record<string, [number, number]> = {};
  for (const st of [...state.channels, ...state.buses, state.main]) {
    if (!st.meter) continue;
    const r = meters.get(st.meter);
    if (r) m[st.meter] = [peakDb(r.peak), peakDb(r.peakR ?? r.peak)];
  }
  return { m, loud: loud ? [lufs(loud.momentary), lufs(loud.shortTerm), lufs(loud.integrated)] : [null, null, null] };
}

export interface FeedSources {
  /** booth pages open now (from the engine's remote.status) */
  viewers: () => number;
  state: () => ConsoleState;
  device: () => { name?: string; sampleRate?: number; bufferSize?: number } | undefined;
  meters: () => Map<string, MeterReading>;
  loudness: () => LoudnessReading | null;
  perf: () => { load?: number; xruns?: number; late?: number } | undefined;
  send: (msg: object) => void;
}

/** Runs while the console is connected: state when it changes (checked 4x a second), meters at 10 Hz.
 *  Sends nothing while no booth page is open. Returns a stop function. */
export function startRemoteFeed(src: FeedSources): () => void {
  let lastJson = '';
  let snap: RemoteState | null = null;
  let tick = 0;
  const timer = setInterval(() => {
    if (src.viewers() <= 0) {
      lastJson = '';
      return;
    }
    tick++;
    if (!snap || tick % 3 === 0) {
      snap = remoteSnapshot(src.state(), src.device());
      const json = JSON.stringify(snap);
      if (json !== lastJson) {
        lastJson = json;
        src.send({ type: 'remote.state', state: snap });
      }
    }
    const frame = remoteMeterFrame(snap, src.meters(), src.loudness());
    const p = src.perf();
    if (p) Object.assign(frame, { load: p.load, xruns: p.xruns, late: p.late });
    src.send({ type: 'remote.meters', ...frame });
  }, 100);
  return () => clearInterval(timer);
}
