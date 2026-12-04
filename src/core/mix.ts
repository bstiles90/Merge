// Pure mix maths: how faders, DCAs, mute groups, solos and mix-minus combine into
// the actual gains the engine applies. Kept free of Web Audio so it is unit tested
// and portable to a native engine.

import type { Bus, Channel, ConsoleState, SendTap } from './types';
import { isPreFader, sendTap, tapAfterCount } from './sends';

export const NEG_INF = -Infinity;
export const MIN_DB = -90;

export function dbToGain(db: number): number {
  if (!isFinite(db) || db <= MIN_DB) return 0;
  return Math.pow(10, db / 20);
}

export function gainToDb(g: number): number {
  if (g <= 0) return NEG_INF;
  return 20 * Math.log10(g);
}

// Console-style fader taper. Position 0..1 -> dB.
const TAPER: [number, number][] = [
  [0, MIN_DB],
  [0.04, -60],
  [0.15, -40],
  [0.3, -25],
  [0.45, -15],
  [0.6, -7.5],
  [0.75, 0],
  [0.875, 5],
  [1, 10],
];

export function faderPosToDb(pos: number): number {
  const p = Math.min(1, Math.max(0, pos));
  if (p <= 0) return NEG_INF;
  for (let i = 1; i < TAPER.length; i++) {
    const [p1, d1] = TAPER[i];
    const [p0, d0] = TAPER[i - 1];
    if (p <= p1) return d0 + ((p - p0) / (p1 - p0)) * (d1 - d0);
  }
  return 10;
}

export function faderDbToPos(db: number): number {
  if (!isFinite(db) || db <= MIN_DB) return 0;
  if (db >= 10) return 1;
  for (let i = 1; i < TAPER.length; i++) {
    const [p1, d1] = TAPER[i];
    const [p0, d0] = TAPER[i - 1];
    if (db <= d1) return p0 + ((db - d0) / (d1 - d0)) * (p1 - p0);
  }
  return 1;
}

export function formatDb(db: number, digits = 1): string {
  if (!isFinite(db) || db <= MIN_DB) return '-∞';
  return (db > 0 ? '+' : '') + db.toFixed(digits);
}

/** Why a strip is muted – useful for UI (e.g. show a mute-group mute differently). */
export interface MuteReason {
  muted: boolean;
  self: boolean;
  groups: string[];
  dcas: string[];
}

export function channelMuteReason(s: Pick<ConsoleState, 'muteGroups' | 'dcas'>, ch: Channel): MuteReason {
  const groups = ch.muteGroups.filter((g) => s.muteGroups.find((m) => m.id === g)?.active);
  const dcas = ch.dcas.filter((d) => s.dcas.find((x) => x.id === d)?.mute);
  return { muted: ch.mute || groups.length > 0 || dcas.length > 0, self: ch.mute, groups, dcas };
}

export function busMuteReason(s: Pick<ConsoleState, 'muteGroups' | 'dcas'>, bus: Bus): MuteReason {
  const groups = bus.muteGroups.filter((g) => s.muteGroups.find((m) => m.id === g)?.active);
  const dcas = (bus.dcas ?? []).filter((d) => s.dcas.find((x) => x.id === d)?.mute);
  return { muted: bus.mute || groups.length > 0 || dcas.length > 0, self: bus.mute, groups, dcas };
}

/** A fader level after its DCAs' offsets are applied (dB); any DCA at -inf silences it. */
export function effectiveFaderDb(s: Pick<ConsoleState, 'dcas'>, faderDb: number, dcaIds: readonly string[]): number {
  if (!isFinite(faderDb)) return NEG_INF;
  let db = faderDb;
  for (const id of dcaIds) {
    const d = s.dcas.find((x) => x.id === id);
    if (!d) continue;
    if (!isFinite(d.faderDb)) return NEG_INF;
    db += d.faderDb;
  }
  return Math.min(db, 10 + 10 * Math.max(1, dcaIds.length));
}

/** Channel fader level after DCA offsets are applied (dB). */
export const channelEffectiveFaderDb = (s: Pick<ConsoleState, 'dcas'> & { intelOffsets?: Record<string, number> }, ch: Channel) =>
  effectiveFaderDb(s, ch.faderDb, ch.dcas) + (s.intelOffsets?.[ch.id] ?? 0); // Intelligence's ride, like a DCA
/** Bus fader level after DCA offsets are applied (dB). */
export const busEffectiveFaderDb = (s: Pick<ConsoleState, 'dcas'> & { intelOffsets?: Record<string, number> }, b: Bus) =>
  effectiveFaderDb(s, b.faderDb, b.dcas ?? []) + (s.intelOffsets?.[b.id] ?? 0); // Intelligence rides FX returns too

export interface ChannelGains {
  /** post-fader gain into the main bus (0 if muted or unassigned) */
  main: number;
  /** post-fader gain (fader + DCA + mute), before main assign */
  post: number;
  /** output assignment gains to buses (groups), panned like Main LR */
  routes: Record<string, number>;
  sends: Record<string, { gain: number; pre: boolean; tap: SendTap; after?: number }>;
  /** gain into the cue (solo) bus */
  cue: number;
  cuePre: boolean;
}

export function anySolo(s: Pick<ConsoleState, 'channels' | 'buses'>): boolean {
  return s.channels.some((c) => c.solo) || s.buses.some((b) => b.solo);
}

/** Virtual soundcheck: every channel that has a recording plays it back. */
export function virtualSoundcheck(s: Pick<ConsoleState, 'channels' | 'clips'>): boolean {
  const withClips = s.channels.filter((c) => s.clips.some((k) => k.trackId === c.id));
  return withClips.length > 0 && withClips.every((c) => c.inputMode === 'playback');
}

/**
 * Solo works two ways. Live, it's PFL / AFL: the soloed strips go to the cue (monitor) and the
 * house mix is untouched. In virtual soundcheck it's a DAW solo (solo in place): everything not
 * soloed is silenced in the mix itself, so an EQ can be dialled in on the soloed strip through
 * its buses and returns as the room will hear it.
 */
export function soloInPlace(s: Pick<ConsoleState, 'channels' | 'buses' | 'clips'>): boolean {
  return virtualSoundcheck(s);
}

const channelTargets = (ch: Channel) => [
  ...(ch.routes ?? []),
  ...Object.entries(ch.sends).filter(([, v]) => v.on && isFinite(v.levelDb)).map(([id]) => id),
];
const busTargets = (b: Bus) => [
  ...(b.output && b.output !== 'main' && b.output !== 'none' ? [b.output] : []),
  ...Object.entries(b.sends ?? {}).filter(([t, v]) => v.on && t !== b.id).map(([t]) => t),
];

const pathsMemo = new WeakMap<object, SoloPaths>();
/** Solo in place: what stays audible, and how.
 *  - `ch` / `bus`: fully audible: soloed channels; soloed buses and everything they feed.
 *  - `feedCh` / `feedBus`: only feeding a soloed bus (the vocal under a soloed verb return, a
 *    group bus that sends to it): audible only along the paths into it, never straight to Main LR
 *    or into anything else. Soloing a verb return plays the verb, not the dry vocal. */
export interface SoloPaths { ch: Set<string>; bus: Set<string>; feedCh: Set<string>; feedBus: Set<string> }

export function soloPaths(s: Pick<ConsoleState, 'channels' | 'buses'>): SoloPaths {
  const hit = pathsMemo.get(s);
  if (hit) return hit;
  const ch = new Set<string>(), bus = new Set<string>(), feedCh = new Set<string>(), feedBus = new Set<string>();
  const busById = new Map(s.buses.map((b) => [b.id, b]));
  const down = (id: string) => {
    if (bus.has(id)) return;
    const b = busById.get(id);
    if (!b) return;
    bus.add(id);
    busTargets(b).forEach(down);
  };
  for (const c of s.channels) if (c.solo) { ch.add(c.id); channelTargets(c).forEach(down); }
  for (const b of s.buses) if (b.solo) down(b.id);
  // upstream of the soloed buses: who feeds them (channels, and buses on the way)
  const feeders = new Map<string, { ch: string[]; bus: string[] }>();
  const add = (t: string) => feeders.get(t) ?? (feeders.set(t, { ch: [], bus: [] }), feeders.get(t)!);
  for (const c of s.channels) for (const t of channelTargets(c)) add(t).ch.push(c.id);
  for (const b of s.buses) for (const t of busTargets(b)) add(t).bus.push(b.id);
  const upSeen = new Set<string>();
  const up = (id: string) => {
    if (upSeen.has(id)) return;
    upSeen.add(id);
    const f = feeders.get(id);
    if (!f) return;
    for (const c of f.ch) if (!ch.has(c)) feedCh.add(c);
    for (const b of f.bus) if (!bus.has(b)) { feedBus.add(b); up(b); }
  };
  for (const b of s.buses) if (b.solo) up(b.id);
  const out = { ch, bus, feedCh, feedBus };
  pathsMemo.set(s, out);
  return out;
}

/** the old shape (fully audible strips), for callers that only ask "is it heard at all" */
export function soloAudible(s: Pick<ConsoleState, 'channels' | 'buses'>): { ch: Set<string>; bus: Set<string> } {
  const p = soloPaths(s);
  return { ch: new Set([...p.ch, ...p.feedCh]), bus: new Set([...p.bus, ...p.feedBus]) };
}

/** Solo in place is on and silences this channel / bus. */
export function soloSilences(s: ConsoleState, kind: 'ch' | 'bus', id: string): boolean {
  if (!anySolo(s) || !soloInPlace(s)) return false;
  const p = soloPaths(s);
  return kind === 'ch' ? !p.ch.has(id) && !p.feedCh.has(id) : !p.bus.has(id) && !p.feedBus.has(id);
}

/** Solo in place: a strip that only feeds a soloed bus may send only along the paths into it
 *  (to a soloed bus or one on the way), not to Main LR or anywhere else. */
export function soloFeedOnly(s: ConsoleState, kind: 'ch' | 'bus', id: string): boolean {
  if (!anySolo(s) || !soloInPlace(s)) return false;
  const p = soloPaths(s);
  return kind === 'ch' ? p.feedCh.has(id) && !p.ch.has(id) : p.feedBus.has(id) && !p.bus.has(id);
}
export function soloPathOpen(s: ConsoleState, target: string): boolean {
  const p = soloPaths(s);
  return p.bus.has(target) || p.feedBus.has(target);
}

export function computeChannelGains(s: ConsoleState, ch: Channel): ChannelGains {
  const sip = soloInPlace(s);
  const mute = channelMuteReason(s, ch).muted || soloSilences(s, 'ch', ch.id);
  const post = mute ? 0 : dbToGain(channelEffectiveFaderDb(s, ch));
  // only feeding a soloed bus (solo in place): heard only through it
  const feedOnly = soloFeedOnly(s, 'ch', ch.id);
  const open = (target: string) => !feedOnly || soloPathOpen(s, target);
  const sends: ChannelGains['sends'] = {};
  for (const bus of s.buses) {
    if (bus.type === 'mixminus') {
      // Mix-minus: everything going to the main mix, minus the excluded source,
      // at the channel's post-fader level.
      const on = ch.mainAssign && bus.mixMinusExclude !== ch.id;
      sends[bus.id] = { gain: on ? post : 0, pre: false, tap: 'psp' };
      continue;
    }
    const send = ch.sends[bus.id];
    if (!send || !send.on || mute || !open(bus.id)) {
      sends[bus.id] = { gain: 0, pre: send?.pre ?? false, tap: send ? sendTap(send) : 'post' };
      continue;
    }
    const sendGain = dbToGain(send.levelDb);
    const tap = sendTap(send);
    const pre = isPreFader(tap);
    sends[bus.id] = { gain: pre ? sendGain : sendGain * post, pre, tap, after: tapAfterCount(ch, send) };
  }
  // output assignments to buses (groups): at the channel's post-fader level, panned like Main LR
  const routes: Record<string, number> = {};
  for (const id of ch.routes ?? []) if (s.buses.some((b) => b.id === id && b.type !== 'mixminus')) routes[id] = open(id) ? post : 0;
  const pfl = s.monitor.soloMode === 'pfl';
  return {
    main: ch.mainAssign && !feedOnly ? post : 0,
    post,
    routes,
    sends,
    cue: ch.solo && !sip ? (pfl ? 1 : post) : 0,
    cuePre: pfl,
  };
}

export function computeBusGain(s: ConsoleState, bus: Bus): { out: number; cue: number } {
  const mute = busMuteReason(s, bus).muted || soloSilences(s, 'bus', bus.id);
  const out = mute ? 0 : dbToGain(busEffectiveFaderDb(s, bus));
  return { out, cue: bus.solo && !soloInPlace(s) ? (s.monitor.soloMode === 'pfl' ? 1 : out) : 0 };
}

export function computeMainGain(s: ConsoleState): number {
  return s.main.mute ? 0 : dbToGain(s.main.faderDb);
}

/** Monitor output gain, with dim applied. */
export function computeMonitorGain(s: ConsoleState): number {
  return dbToGain(s.monitor.levelDb + (s.monitor.dim ? s.monitor.dimDb : 0));
}

/** The solo button's label: SOLO (in place, virtual soundcheck) or PFL / AFL (to the cue, live). */
export function soloLabel(s: Pick<ConsoleState, 'channels' | 'buses' | 'clips' | 'monitor'>): string {
  return soloInPlace(s) ? 'SOLO' : s.monitor.soloMode === 'pfl' ? 'PFL' : 'AFL';
}
