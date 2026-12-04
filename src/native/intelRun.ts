// Merge Intelligence Beta: the movers, running. While Intelligence is in Watch or Ride the engine
// measures, with the meters: each channel's loudness after its plugins (K-weighted), each
// channel's tone (octave bands, about 7 times a second), and each bus's mid and side after its
// fader. Every second:
//   - the balance mover (balance.ts) moves whole groups against each other, like a DCA on all the
//     group's channels;
//   - the tone mover (tone.ts) moves the channels inside each group against each other, toward the
//     group's tone in the profile, keeping the group's level;
//   - the space mover (space.ts) moves each group's FX returns, toward how wide and how wet the
//     profile's stems are.
// Watch only shows the moves; Ride makes them, within the chosen range (Normal for services, Wide
// and Max to find out how corrective it can be). Moving a channel fader holds that channel and its
// group for 10 s, moving an FX return's fader holds that group's FX (the engineer wins). Leaving
// Ride eases everything back to nothing.

import { create } from 'zustand';
import { BalanceMover, groupOf, INTEL_RANGES, rideStep, type BalanceView, type ChannelFeed, type Group, type IntelRange } from '../intelligence/balance';
import { ToneMover, toneRideStep, type ToneChannelFeed, type ToneGroupView } from '../intelligence/tone';
import { SpaceMover, type SpaceFeed, type SpaceGroupView } from '../intelligence/space';
import { computeBusGain, computeChannelGains, dbToGain } from '../core/mix';
import { useConsole } from '../core/store';
import { withoutHistory } from '../core/history';
import type { ConsoleState } from '../core/types';
import { onBusSpace, onKPower, onTone } from './bridge';

export const HOLD_AFTER_TOUCH_MS = 10_000;

export const useIntel = create<{
  view?: BalanceView;
  groupOffsets: Partial<Record<Group, number>>;
  held: Partial<Record<Group, boolean>>;
  /** inside the groups: each group's tone against the profile, and each channel's own offset */
  tone?: ToneGroupView[];
  toneOffsets: Record<string, number>;
  /** whether the channels inside each group are moved too (on by default) */
  toneOn: boolean;
  /** each group's width and tail against the profile, and the offset on its FX returns */
  space?: SpaceGroupView[];
  fxOffsets: Partial<Record<Group, number>>;
  fxOn: boolean;
  /** how far it may go */
  range: IntelRange;
  /** how far toward the profile it aims (0..1); undefined = the profile's own setting */
  aim?: number;
}>(() => ({ groupOffsets: {}, held: {}, toneOffsets: {}, toneOn: true, fxOffsets: {}, fxOn: true, range: 'normal' }));

let mover: BalanceMover | null = null;
let toneMover: ToneMover | null = null;
let spaceMover: SpaceMover | null = null;
const unsubs: (() => void)[] = [];
let lastAt = 0;
let lastEval = 0;
let lastToneAt = 0;
let lastSpaceAt = 0;
let groupOffsets: Partial<Record<Group, number>> = {};
let toneOffsets: Record<string, number> = {};
let fxOffsets: Partial<Record<Group, number>> = {};
const holdUntil: Partial<Record<Group, number>> = {};
const holdChannelUntil: Record<string, number> = {};
const holdFxUntil: Partial<Record<Group, number>> = {};
let decayTimer: ReturnType<typeof setInterval> | null = null;

const partnerOf = (s: ConsoleState, id: string) => {
  const l = s.stereoLinks.find((x) => x.left === id || x.right === id);
  return l ? (l.left === id ? l.right : l.left) : undefined;
};
const busIndex = (id: string) => Number(id.slice(3)) - 1;

/** Each channel's group (the engineer's choice, its group bus, or its name). */
export function channelGroups(s: ConsoleState): Map<string, Group> {
  const busName = (id: string) => s.buses.find((b) => b.id === id)?.name;
  const out = new Map<string, Group>();
  for (const c of s.channels) {
    const g = groupOf(c, busName);
    if (g) out.set(c.id, g);
  }
  return out;
}

/** The gain of the bus a channel is routed to on its way to Main LR (its fader, DCAs and mute),
 *  and of any bus that one feeds: a group's level counts its bus fader too, so pulling the Drums
 *  bus down shows up as quieter drums. (Bus compression isn't in it yet.) No bus: 1. */
export function busPathGain(s: ConsoleState, routes: string[]): number {
  let g = 1;
  let id: string | undefined = routes[0];
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    const b = s.buses.find((x) => x.id === id);
    if (!b) break;
    g *= computeBusGain(s, b).out;
    id = b.output && b.output !== 'main' && b.output !== 'none' ? b.output : undefined;
  }
  return g;
}

/** the gain a bus's output meets after it (the buses it goes through on the way to Main LR) */
const afterBus = (s: ConsoleState, busId: string) => {
  const b = s.buses.find((x) => x.id === busId);
  return b?.output && b.output !== 'main' && b.output !== 'none' ? busPathGain(s, [b.output]) : b?.output === 'none' ? 0 : 1;
};

/** What each group is made of for width and tail: its group bus (where most of its channels go)
 *  and the FX returns it feeds (buses that get most of their sends from its channels or its group
 *  bus, and aren't any group's bus themselves). */
export function spaceFeeds(s: ConsoleState, groups: Map<string, Group>): SpaceFeed[] {
  const groupBus = new Map<Group, string>();
  const byGroup = new Map<Group, Map<string, number>>();
  for (const c of s.channels) {
    const g = groups.get(c.id);
    const r = c.routes?.[0];
    if (!g || !r) continue;
    const m = byGroup.get(g) ?? new Map<string, number>();
    m.set(r, (m.get(r) ?? 0) + 1);
    byGroup.set(g, m);
  }
  for (const [g, m] of byGroup) groupBus.set(g, [...m.entries()].sort((a, b) => b[1] - a[1])[0][0]);
  const groupBuses = new Set(groupBus.values());
  const busGroup = new Map([...groupBus.entries()].map(([g, b]) => [b, g] as const));
  // what feeds each other bus, by group
  const feeds = new Map<string, Map<Group, number>>();
  const add = (bus: string, g: Group, v: number) => {
    const m = feeds.get(bus) ?? new Map<Group, number>();
    m.set(g, (m.get(g) ?? 0) + v);
    feeds.set(bus, m);
  };
  for (const c of s.channels) {
    const g = groups.get(c.id);
    if (!g) continue;
    const post = computeChannelGains(s, c).post;
    for (const [bus, snd] of Object.entries(c.sends ?? {})) if (snd.on && !groupBuses.has(bus)) add(bus, g, dbToGain(snd.levelDb) * (snd.pre ? 1 : post));
  }
  for (const b of s.buses) {
    const g = busGroup.get(b.id);
    if (!g) continue;
    for (const [bus, snd] of Object.entries(b.sends ?? {})) if (snd.on && !groupBuses.has(bus)) add(bus, g, dbToGain(snd.levelDb));
  }
  const out: SpaceFeed[] = [];
  for (const [g, bus] of groupBus) {
    const wet: SpaceFeed['wet'] = [];
    for (const [fx, m] of feeds) {
      const total = [...m.values()].reduce((a, b) => a + b, 0);
      if (total > 0 && (m.get(g) ?? 0) >= 0.6 * total) wet.push({ bus: busIndex(fx), gain: afterBus(s, fx), id: fx });
    }
    out.push({ g, dry: [{ bus: busIndex(bus), gain: afterBus(s, bus) }], wet });
  }
  // groups whose channels go to no bus: no width measurement
  for (const g of new Set(groups.values())) if (!groupBus.has(g)) out.push({ g, dry: [], wet: [] });
  return out;
}

function toneFeeds(s: ConsoleState, groups: Map<string, Group>, now: number): ToneChannelFeed[] {
  return s.channels.map((c) => ({
    id: c.id,
    group: groups.get(c.id),
    post: computeChannelGains(s, c).post * busPathGain(s, c.routes ?? []),
    partner: partnerOf(s, c.id),
    held: (holdChannelUntil[c.id] ?? 0) > now,
  }));
}

function applyOffsets() {
  const s = useConsole.getState();
  const groups = channelGroups(s);
  const next: Record<string, number> = {};
  for (const [id, g] of groups) {
    const o = (groupOffsets[g] ?? 0) + (toneOffsets[id] ?? 0);
    if (Math.abs(o) >= 0.01) next[id] = Math.round(o * 100) / 100;
  }
  for (const f of spaceFeeds(s, groups)) {
    const o = fxOffsets[f.g] ?? 0;
    if (Math.abs(o) >= 0.01) for (const w of f.wet) next[w.id] = Math.round(o * 100) / 100;
  }
  if (JSON.stringify(next) !== JSON.stringify(s.intelOffsets ?? {})) withoutHistory(() => useConsole.setState({ intelOffsets: next }));
  useIntel.setState({ groupOffsets: { ...groupOffsets }, toneOffsets: { ...toneOffsets }, fxOffsets: { ...fxOffsets } });
}

function onFrame(kp: number[], progMom: number | null) {
  if (!mover) return;
  const now = performance.now();
  const dt = lastAt ? Math.min(200, Math.max(1, now - lastAt)) : 33;
  lastAt = now;
  const s = useConsole.getState();
  const groups = channelGroups(s);
  const kpow: Record<string, number> = {};
  kp.forEach((v, i) => (kpow[`ch${i + 1}`] = v));
  const feeds: ChannelFeed[] = s.channels.map((c) => ({ id: c.id, group: groups.get(c.id), post: computeChannelGains(s, c).post * busPathGain(s, c.routes ?? []) }));
  mover.addFrame(kpow, feeds, dt, progMom ?? -Infinity);
  if (now - lastEval < 1000) return;
  lastEval = now;
  evaluateAll(s, groups, now);
}

function evaluateAll(s: ConsoleState, groups: Map<string, Group>, now: number) {
  if (!mover) return;
  const intel = useIntel.getState();
  const R = INTEL_RANGES[intel.range];
  mover.betaOverride = intel.aim;
  if (toneMover) toneMover.betaOverride = intel.aim;
  if (spaceMover) spaceMover.betaOverride = intel.aim;
  const counts: Partial<Record<Group, number>> = {};
  for (const g of groups.values()) counts[g] = (counts[g] ?? 0) + 1;
  const view = mover.evaluate(counts);
  const held: Partial<Record<Group, boolean>> = {};
  for (const g of Object.keys(holdUntil) as Group[]) if ((holdUntil[g] ?? 0) > now) held[g] = true;
  const tone = toneMover && intel.toneOn ? toneMover.evaluate(toneFeeds(s, groups, now), R.tone[0]) : undefined;
  const sfeeds = spaceFeeds(s, groups);
  const space = spaceMover && intel.fxOn ? spaceMover.evaluate(sfeeds, R.fx[0]) : undefined;
  useIntel.setState({ view, held, tone, space });
  if (s.intelMode !== 'ride') return;
  const proposal = Object.fromEntries(Object.entries(view.proposal).filter(([g]) => !held[g as Group]));
  groupOffsets = rideStep(groupOffsets, proposal, 1, R.group[0], R.group[1]);
  if (tone) {
    const moves: Record<string, number> = {};
    for (const t of tone) if (!held[t.g]) Object.assign(moves, t.moves);
    toneOffsets = toneRideStep(toneOffsets, moves, 1, R.tone[0], R.tone[1]);
  } else ease(toneOffsets, 0.5);
  if (space && spaceMover) {
    for (const v of space) {
      if (!v.move || (holdFxUntil[v.g] ?? 0) > now) continue;
      const before = fxOffsets[v.g] ?? 0;
      const step = Math.max(-R.fx[1], Math.min(R.fx[1], 0.5 * v.move));
      const after = Math.round(Math.max(-R.fx[0], Math.min(R.fx[0], before + step)) * 100) / 100;
      fxOffsets[v.g] = after;
      spaceMover.applied(v.g, after - before);
    }
  } else ease(fxOffsets as Record<string, number>, 1);
  applyOffsets();
}

/** a switched-off part eases its offsets back, `rate` dB a second */
function ease(o: Record<string, number>, rate: number) {
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (Math.abs(v) <= rate) delete o[k];
    else o[k] = v - rate * Math.sign(v);
  }
}

function onToneFrame(tb: (number[] | null)[]) {
  if (!toneMover || !mover) return;
  const now = performance.now();
  const dtS = lastToneAt ? Math.min(1, Math.max(0.02, (now - lastToneAt) / 1000)) : 0.133;
  lastToneAt = now;
  const s = useConsole.getState();
  const m = mover;
  toneMover.addFrame(tb, toneFeeds(s, channelGroups(s), now), (g) => m.isActive(g), dtS);
}

function onSpaceFrame(bs: (number[] | -1 | null)[]) {
  if (!spaceMover || !mover) return;
  const now = performance.now();
  const dt = lastSpaceAt ? Math.min(200, Math.max(1, now - lastSpaceAt)) : 33;
  lastSpaceAt = now;
  const s = useConsole.getState();
  const m = mover;
  spaceMover.addFrame(bs, spaceFeeds(s, channelGroups(s)), (g) => m.isActive(g), dt);
}

function start() {
  const p = useConsole.getState().intelProfile;
  if (!p) return;
  stopDecay();
  mover = new BalanceMover(p);
  toneMover = new ToneMover(p);
  spaceMover = new SpaceMover(p);
  lastAt = lastEval = lastToneAt = lastSpaceAt = 0;
  unsubs.splice(0).forEach((u) => u());
  unsubs.push(onKPower(onFrame), onTone(onToneFrame), onBusSpace(onSpaceFrame));
}

function stop() {
  unsubs.splice(0).forEach((u) => u());
  mover = null;
  toneMover = null;
  spaceMover = null;
  useIntel.setState({ view: undefined, tone: undefined, space: undefined });
}

const anyOffset = () => [groupOffsets, toneOffsets, fxOffsets].some((o) => Object.values(o).some((v) => v));

/** leaving Ride: the offsets go back to nothing, 1 dB a second */
function startDecay() {
  if (decayTimer) return;
  decayTimer = setInterval(() => {
    ease(groupOffsets as Record<string, number>, 1);
    ease(toneOffsets, 1);
    ease(fxOffsets as Record<string, number>, 1);
    applyOffsets();
    if (!anyOffset()) stopDecay();
  }, 1000);
}
function stopDecay() {
  if (decayTimer) clearInterval(decayTimer);
  decayTimer = null;
}

useConsole.subscribe((s, prev) => {
  if (s.intelMode === 'ride') {
    // the engineer moved a fader: that channel and its group are left alone for a while
    if (s.channels !== prev.channels) {
      const groups = channelGroups(s);
      for (let i = 0; i < s.channels.length; i++) {
        const a = s.channels[i], b = prev.channels[i];
        if (b && a.faderDb !== b.faderDb) {
          const g = groups.get(a.id);
          if (g) holdUntil[g] = performance.now() + HOLD_AFTER_TOUCH_MS;
          holdChannelUntil[a.id] = performance.now() + HOLD_AFTER_TOUCH_MS;
        }
      }
    }
    // ...or an FX return's fader: that group's FX is left alone
    if (s.buses !== prev.buses) {
      const moved = s.buses.filter((b, i) => prev.buses[i] && b.faderDb !== prev.buses[i].faderDb).map((b) => b.id);
      if (moved.length)
        for (const f of spaceFeeds(s, channelGroups(s))) if (f.wet.some((w) => moved.includes(w.id))) holdFxUntil[f.g] = performance.now() + HOLD_AFTER_TOUCH_MS;
    }
  }
  if (s.intelMode === prev.intelMode && s.intelProfile === prev.intelProfile) return;
  const on = !!s.intelProfile && (s.intelMode === 'watch' || s.intelMode === 'ride');
  if (on && (!mover || s.intelProfile !== prev.intelProfile)) start();
  if (!on) stop();
  if (s.intelMode !== 'ride' && anyOffset()) startDecay();
});

/** Set Intelligence's mode (off / watch / ride). */
export const setIntelMode = (mode: 'off' | 'watch' | 'ride') => useConsole.setState({ intelMode: mode });
/** Move the channels inside each group too (on), or only whole groups (off). */
export const setToneOn = (on: boolean) => useIntel.setState({ toneOn: on, ...(on ? {} : { tone: undefined }) });
/** Ride each group's FX returns toward the profile's width and tail (on), or leave them (off). */
export const setFxOn = (on: boolean) => useIntel.setState({ fxOn: on, ...(on ? {} : { space: undefined }) });
/** How far Intelligence may go; offsets past the new limits come back inside them on the next step. */
export const setIntelRange = (range: IntelRange) => useIntel.setState({ range });
/** How far toward the profile it aims (0..1), or undefined for the profile's own setting. */
export const setIntelAim = (aim: number | undefined) => useIntel.setState({ aim });
