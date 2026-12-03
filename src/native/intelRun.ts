// Merge Intelligence Beta: the balance mover, running. While Intelligence is in Watch or Ride, the
// engine measures each channel's loudness after its plugins (K-weighted) and sends it with the
// meters; this sums it into groups, and every second asks the balance mover where the mix stands
// against the Sound Profile. Watch only shows the moves; Ride makes them: each group's offset goes
// onto all its channels (like a DCA), at most 1 dB a second and never past 4 dB. Moving a fader
// holds that channel's group for 10 s (the engineer wins). Leaving Ride eases the offsets back to
// nothing at 1 dB a second.
//
// Inside each group the tone mover works the channels against each other (tone.ts): the engine
// also sends each channel's octave bands, and each channel gets its own small offset (at most
// 3 dB, 0.5 dB a second) on top of its group's, bringing the group's tone toward the profile
// without changing its level. Moving a channel's fader holds that channel too.

import { create } from 'zustand';
import { BalanceMover, groupOf, rideStep, type BalanceView, type ChannelFeed, type Group } from '../intelligence/balance';
import { computeBusGain, computeChannelGains } from '../core/mix';
import { useConsole } from '../core/store';
import { withoutHistory } from '../core/history';
import type { ConsoleState } from '../core/types';
import { onKPower, onTone } from './bridge';
import { ToneMover, toneRideStep, type ToneChannelFeed, type ToneGroupView } from '../intelligence/tone';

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
}>(() => ({ groupOffsets: {}, held: {}, toneOffsets: {}, toneOn: true }));

let mover: BalanceMover | null = null;
let unsubscribe: (() => void) | null = null;
let lastAt = 0;
let lastEval = 0;
let groupOffsets: Partial<Record<Group, number>> = {};
const holdUntil: Partial<Record<Group, number>> = {};
let decayTimer: ReturnType<typeof setInterval> | null = null;
let toneMover: ToneMover | null = null;
let toneUnsub: (() => void) | null = null;
let lastToneAt = 0;
let toneOffsets: Record<string, number> = {};
const holdChannelUntil: Record<string, number> = {};

const partnerOf = (s: ConsoleState, id: string) => {
  const l = s.stereoLinks.find((x) => x.left === id || x.right === id);
  return l ? (l.left === id ? l.right : l.left) : undefined;
};

function toneFeeds(s: ConsoleState, groups: Map<string, Group>, now: number): ToneChannelFeed[] {
  return s.channels.map((c) => ({
    id: c.id,
    group: groups.get(c.id),
    post: computeChannelGains(s, c).post * busPathGain(s, c.routes ?? []),
    partner: partnerOf(s, c.id),
    held: (holdChannelUntil[c.id] ?? 0) > now,
  }));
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

function applyOffsets() {
  const s = useConsole.getState();
  const groups = channelGroups(s);
  const next: Record<string, number> = {};
  for (const [id, g] of groups) {
    const o = (groupOffsets[g] ?? 0) + (toneOffsets[id] ?? 0);
    if (Math.abs(o) >= 0.01) next[id] = Math.round(o * 100) / 100;
  }
  if (JSON.stringify(next) !== JSON.stringify(s.intelOffsets ?? {})) withoutHistory(() => useConsole.setState({ intelOffsets: next }));
  useIntel.setState({ groupOffsets: { ...groupOffsets }, toneOffsets: { ...toneOffsets } });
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
  const counts: Partial<Record<Group, number>> = {};
  for (const g of groups.values()) counts[g] = (counts[g] ?? 0) + 1;
  const view = mover.evaluate(counts);
  const held: Partial<Record<Group, boolean>> = {};
  for (const g of Object.keys(holdUntil) as Group[]) if ((holdUntil[g] ?? 0) > now) held[g] = true;
  const toneOn = useIntel.getState().toneOn;
  const tone = toneMover && toneOn ? toneMover.evaluate(toneFeeds(s, groups, now)) : undefined;
  useIntel.setState({ view, held, tone });
  if (s.intelMode === 'ride') {
    const proposal = Object.fromEntries(Object.entries(view.proposal).filter(([g]) => !held[g as Group]));
    groupOffsets = rideStep(groupOffsets, proposal);
    if (tone) {
      const moves: Record<string, number> = {};
      for (const t of tone) if (!held[t.g]) Object.assign(moves, t.moves);
      toneOffsets = toneRideStep(toneOffsets, moves);
    }
    if (!toneOn) easeTone();
    applyOffsets();
  }
}

function start() {
  const p = useConsole.getState().intelProfile;
  if (!p) return;
  stopDecay();
  mover = new BalanceMover(p);
  toneMover = new ToneMover(p);
  lastAt = 0;
  lastEval = 0;
  lastToneAt = 0;
  unsubscribe?.();
  unsubscribe = onKPower(onFrame);
  toneUnsub?.();
  toneUnsub = onTone(onToneFrame);
}

function stop() {
  unsubscribe?.();
  unsubscribe = null;
  toneUnsub?.();
  toneUnsub = null;
  mover = null;
  toneMover = null;
  useIntel.setState({ view: undefined, tone: undefined });
}

/** tone moves switched off while riding: the channel offsets ease back, 0.5 dB a second */
function easeTone() {
  for (const id of Object.keys(toneOffsets)) {
    const o = toneOffsets[id];
    toneOffsets[id] = Math.abs(o) <= 0.5 ? 0 : o - 0.5 * Math.sign(o);
    if (!toneOffsets[id]) delete toneOffsets[id];
  }
}

/** Move the channels inside each group too (on), or only whole groups (off). */
export const setToneOn = (on: boolean) => useIntel.setState({ toneOn: on, ...(on ? {} : { tone: undefined }) });

/** leaving Ride: the offsets go back to nothing, 1 dB a second */
function startDecay() {
  if (decayTimer) return;
  decayTimer = setInterval(() => {
    let any = false;
    for (const g of Object.keys(groupOffsets) as Group[]) {
      const o = groupOffsets[g] ?? 0;
      const n = Math.abs(o) <= 1 ? 0 : o - Math.sign(o);
      groupOffsets[g] = n;
      any = any || n !== 0;
    }
    for (const id of Object.keys(toneOffsets)) {
      const o = toneOffsets[id];
      const n = Math.abs(o) <= 1 ? 0 : o - Math.sign(o);
      if (n) toneOffsets[id] = n;
      else delete toneOffsets[id];
      any = any || n !== 0;
    }
    applyOffsets();
    if (!any) stopDecay();
  }, 1000);
}
function stopDecay() {
  if (decayTimer) clearInterval(decayTimer);
  decayTimer = null;
}

useConsole.subscribe((s, prev) => {
  // the engineer moved a fader: that channel's group is left alone for a while
  if (s.channels !== prev.channels && s.intelMode === 'ride') {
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
  if (s.intelMode === prev.intelMode && s.intelProfile === prev.intelProfile) return;
  const on = !!s.intelProfile && (s.intelMode === 'watch' || s.intelMode === 'ride');
  if (on && (!mover || s.intelProfile !== prev.intelProfile)) start();
  if (!on) stop();
  if (s.intelMode !== 'ride' && (Object.values(groupOffsets).some((o) => o) || Object.values(toneOffsets).some((o) => o))) startDecay();
});

/** Set Intelligence's mode (off / watch / ride). */
export const setIntelMode = (mode: 'off' | 'watch' | 'ride') => useConsole.setState({ intelMode: mode });
