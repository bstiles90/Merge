// The control surfaces in use: their setup (kept per computer), and the live link between each
// surface and the console (events in, faders / lights / displays / meters out).
//
// Several surfaces make one console: a Mackie unit plus extenders each take the next 8 strips
// ("position"), and bank / channel keys on any of them move all of them together.

import { create } from 'zustand';
import { focusedLayerId } from '../../core/layers';
import { useConsole } from '../../core/store';
import type { StripRef } from '../../core/types';
import { registerMeter } from '../../ui/meterLoop';
import { handleGenericMidi, setGenericOutputs } from '../midi';
import { createHui, splitMessages } from './hui';
import { midiSend, onMidiIn, onSurfaceSettings, setNetworkMidi, surfaceSaver, useMidiIo, useMidiPorts } from './io';
import { createMackie } from './mackie';
import { buildView, faderValueToDb, pageOffset, stripData, surfaceStrips, turnVpot } from './model';
import type { Protocol, SurfaceEvent, VpotMode } from './types';

export type SurfaceProtocol = 'mackie' | 'mackie-xt' | 'hui' | 'midi';

export interface SurfaceConfig {
  id: string;
  name: string;
  protocol: SurfaceProtocol;
  input: string;
  output: string;
  /** which 8 of the bank this unit shows: 0 = strips 1-8, 1 = 9-16 (an extender), ... */
  position: number;
  enabled: boolean;
}

export interface SurfaceSettings {
  surfaces: SurfaceConfig[];
  /** follow the page shown on screen (page change moves the surfaces to it) */
  followPage: boolean;
  network: { enabled: boolean; name: string; hosts: { host: string; port: number }[] };
}

export const PROTOCOL_LABEL: Record<SurfaceProtocol, string> = {
  mackie: 'Mackie Control',
  'mackie-xt': 'Mackie Control extender',
  hui: 'HUI',
  midi: 'Generic MIDI (learn)',
};

const defaults = (): SurfaceSettings => ({ surfaces: [], followPage: true, network: { enabled: false, name: 'Merge', hosts: [] } });

export const useSurfaceSettings = create<SurfaceSettings & { loaded: boolean }>(() => ({ ...defaults(), loaded: false }));

/** Live state shown in the UI. */
export const useSurfaceLive = create<{ bank: number; mode: VpotMode; alive: Record<string, number>; lastIn: Record<string, number> }>(() => ({
  bank: 0,
  mode: 'pan',
  alive: {},
  lastIn: {},
}));

// ---------------------------------------------------------------- settings storage
const persist = (text: string) => {
  const save = surfaceSaver();
  if (save) return save(text); // the app: the engine keeps it with the computer's other settings
  try {
    localStorage.setItem('merge.surfaces', text);
  } catch {
    /* storage unavailable */
  }
};
export function loadSurfaceSettings(text: string | null | undefined) {
  let v: Partial<SurfaceSettings> = {};
  try {
    v = JSON.parse(text ?? '{}') ?? {};
  } catch {
    /* corrupt: start fresh */
  }
  const d = defaults();
  useSurfaceSettings.setState({
    surfaces: Array.isArray(v.surfaces) ? v.surfaces : [],
    followPage: v.followPage ?? d.followPage,
    network: { ...d.network, ...(v.network ?? {}) },
    loaded: true,
  });
  applySettings();
}
export function updateSurfaceSettings(fn: (s: SurfaceSettings) => Partial<SurfaceSettings>) {
  const cur = useSurfaceSettings.getState();
  useSurfaceSettings.setState({ ...fn(cur), loaded: true });
  const { surfaces, followPage, network } = useSurfaceSettings.getState();
  persist(JSON.stringify({ format: 'merge-surfaces', version: 1, surfaces, followPage, network }));
  applySettings();
}

// ---------------------------------------------------------------- runtime
interface Live {
  cfg: SurfaceConfig;
  proto: Protocol;
  sent: Map<string, string>; // feedback key → bytes last sent
  touched: Set<number>;
  showLevel: Map<number, number>; // strip → until (ms): show the fader level after a move
}
let lives: Live[] = [];
let started = false;

const protocolFor = (p: SurfaceProtocol): Protocol | null =>
  p === 'mackie' ? createMackie() : p === 'mackie-xt' ? createMackie({ extender: true }) : p === 'hui' ? createHui() : null;

/** The console strips a unit shows now. */
export function stripsFor(cfg: Pick<SurfaceConfig, 'position'>, bank = useSurfaceLive.getState().bank): (StripRef | null)[] {
  const list = surfaceStrips(useConsole.getState());
  return Array.from({ length: 8 }, (_, i) => list[bank + cfg.position * 8 + i] ?? null);
}

function send(l: Live, msgs: number[][]) {
  if (l.cfg.output) midiSend(l.cfg.output, msgs);
}

/** Send what changed since last time (everything when `full`). */
function refresh(l: Live, full = false) {
  const s = useConsole.getState();
  const now = performance.now();
  const showing = new Set([...l.showLevel].filter(([, until]) => until > now).map(([i]) => i));
  const view = buildView(s, stripsFor(l.cfg), useSurfaceLive.getState().mode, l.touched, showing);
  const fb = l.proto.render(view);
  const out: number[][] = [];
  for (const [key, bytes] of fb) {
    // a fader being held: don't drive its motor against the operator's hand
    if (key.startsWith('fader') && l.touched.has(Number(key.slice(5)))) continue;
    if (key === 'master' && l.touched.has(8)) continue;
    const str = bytes.join(',');
    if (!full && l.sent.get(key) === str) continue;
    l.sent.set(key, str);
    out.push(...splitMessages(bytes));
  }
  send(l, out);
}

let pending = false;
function scheduleRefresh() {
  if (pending) return;
  pending = true;
  setTimeout(() => {
    pending = false;
    for (const l of lives) refresh(l);
  }, 15);
}

function setBank(b: number) {
  const max = Math.max(0, surfaceStrips(useConsole.getState()).length - 1);
  const bank = Math.max(0, Math.min(max, b));
  if (bank !== useSurfaceLive.getState().bank) {
    useSurfaceLive.setState({ bank });
    scheduleRefresh();
  }
}
export const moveBank = (by: number) => setBank(useSurfaceLive.getState().bank + by);

function handle(l: Live, ev: SurfaceEvent) {
  const s = useConsole.getState();
  const refs = stripsFor(l.cfg);
  const ref = 'strip' in ev && ev.strip < 8 ? refs[ev.strip] : null;
  switch (ev.kind) {
    case 'reply':
      send(l, [ev.msg]);
      setTimeout(() => refresh(l, true), 50); // handshake done: show everything
      return;
    case 'alive':
      useSurfaceLive.setState((x) => ({ alive: { ...x.alive, [l.cfg.id]: Date.now() } }));
      return;
    default:
      break;
  }
  // console lock: the surface moves nothing. Touch still counts (so a motor never fights the hand),
  // and a fader pushed while locked goes back to the console's value once it's let go.
  if (s.locked && ev.kind !== 'touch') {
    if (ev.kind === 'fader') {
      l.sent.delete(ev.strip === 8 ? 'master' : `fader${ev.strip}`);
      scheduleRefresh();
    }
    return;
  }
  switch (ev.kind) {
    case 'fader': {
      const db = faderValueToDb(ev.value);
      if (ev.strip === 8) s.updateMain({ faderDb: db });
      else if (ref) {
        if (ref.kind === 'channel') s.updateChannel(ref.id, { faderDb: db });
        else if (ref.kind === 'bus') s.updateBus(ref.id, { faderDb: db });
        else if (ref.kind === 'dca') s.updateDca(ref.id, { faderDb: db });
        l.showLevel.set(ev.strip, performance.now() + 1500);
        setTimeout(scheduleRefresh, 1600);
      }
      return;
    }
    case 'touch':
      if (ev.on) l.touched.add(ev.strip);
      else {
        l.touched.delete(ev.strip);
        // let go: the motor takes the fader to the console's value again
        l.sent.delete(ev.strip === 8 ? 'master' : `fader${ev.strip}`);
      }
      scheduleRefresh();
      return;
    case 'vpot': {
      if (!ref) return;
      const d = stripData(s, ref);
      const patch = d ? turnVpot(d, useSurfaceLive.getState().mode, ev.delta) : null;
      if (patch && ref.kind === 'channel') s.updateChannel(ref.id, patch);
      return;
    }
    case 'vpotPush':
      if (ref?.kind === 'channel' && useSurfaceLive.getState().mode === 'pan') s.updateChannel(ref.id, { pan: 0 });
      return;
    case 'button': {
      if (!ev.down || !ref) return;
      if (ev.button === 'select') s.select(ref);
      else if (ev.button === 'mute') {
        if (ref.kind === 'channel') s.dispatch({ type: 'channel.mute.toggle', args: { id: ref.id } });
        else if (ref.kind === 'bus') s.dispatch({ type: 'bus.mute.toggle', args: { id: ref.id } });
        else if (ref.kind === 'dca') s.dispatch({ type: 'dca.mute.toggle', args: { id: ref.id } });
      } else if (ev.button === 'solo') {
        if (ref.kind === 'channel') s.dispatch({ type: 'channel.solo.toggle', args: { id: ref.id } });
        else if (ref.kind === 'bus') s.updateBus(ref.id, (b) => ({ solo: !b.solo }));
      } else if (ev.button === 'rec' && ref.kind === 'channel') s.updateChannel(ref.id, (c) => ({ recArm: !c.recArm }));
      return;
    }
    case 'nav':
      if (!ev.down) return;
      moveBank(ev.key === 'bankLeft' ? -8 : ev.key === 'bankRight' ? 8 : ev.key === 'chanLeft' ? -1 : 1);
      return;
    case 'assign':
      if (ev.down) {
        useSurfaceLive.setState({ mode: ev.mode });
        scheduleRefresh();
      }
      return;
    case 'transport': {
      if (!ev.down) return;
      const t = s.transport;
      if (ev.key === 'play') s.dispatch({ type: t.playing ? 'transport.stop' : 'transport.toggle', args: {} });
      else if (ev.key === 'stop') s.dispatch({ type: 'transport.stop', args: {} });
      else if (ev.key === 'record') s.dispatch({ type: 'transport.record', args: {} });
      else if (ev.key === 'rewind' || ev.key === 'rtz') s.dispatch({ type: 'transport.rtz', args: {} });
      else if (ev.key === 'loop' && t.loop) s.update((st) => ({ transport: { ...st.transport, loop: { ...st.transport.loop!, on: !st.transport.loop!.on } } }));
      return;
    }
    case 'fkey': {
      const key = s.userKeys[ev.n];
      if (!key) return;
      if (ev.down) s.pressKey(key.id);
      else s.releaseKey(key.id);
      return;
    }
  }
}

function onIn(port: string, msg: number[]) {
  let used = false;
  for (const l of lives) {
    if (l.cfg.input !== port) continue;
    used = true;
    for (const ev of l.proto.decode(msg)) handle(l, ev);
  }
  useSurfaceLive.setState((x) => (Date.now() - (x.lastIn[port] ?? 0) > 500 ? { lastIn: { ...x.lastIn, [port]: Date.now() } } : x));
  // ports not taken by a Mackie / HUI surface: generic MIDI (learned user keys and faders)
  if (!used) handleGenericMidi(msg, port);
}

/** Open the ports the setup needs and (re)build each surface's link. */
function applySettings() {
  const st = useSurfaceSettings.getState();
  const active = st.surfaces.filter((c) => c.enabled);
  useMidiPorts(active.map((c) => c.input), active.map((c) => c.output));
  const old = lives;
  lives = active
    .map((cfg) => {
      const prev = old.find((l) => l.cfg.id === cfg.id && l.cfg.protocol === cfg.protocol && l.cfg.output === cfg.output && l.cfg.input === cfg.input);
      if (prev) return { ...prev, cfg };
      const proto = protocolFor(cfg.protocol);
      return proto ? { cfg, proto, sent: new Map(), touched: new Set<number>(), showLevel: new Map() } : null;
    })
    .filter((l): l is Live => !!l);
  for (const l of lives)
    if (!old.includes(l) && !old.some((o) => o.cfg.id === l.cfg.id && o.proto === l.proto)) {
      send(l, l.proto.hello());
      refresh(l, true);
    }
  setNetworkMidi(st.network.enabled, st.network.name);
  ensureStarted();
}

/** Re-send everything (after the engine reconnects or ports reopen). */
export function resendSurfaces() {
  for (const l of lives) {
    l.sent.clear();
    send(l, l.proto.hello());
    refresh(l, true);
  }
  const st = useSurfaceSettings.getState();
  setNetworkMidi(st.network.enabled, st.network.name);
}

// meters: the latest level of every strip on a surface, sent ~10 times a second
const levels = new Map<string, [number, number]>();
const meterSubs = new Map<string, () => void>();
const meterKey = (r: StripRef | null) => (!r ? '' : r.kind === 'main' ? 'main' : r.id);

function ensureStarted() {
  if (started) return;
  started = true;
  setGenericOutputs(() => useSurfaceSettings.getState().surfaces.filter((c) => c.enabled && c.protocol === 'midi' && c.output).map((c) => c.output));
  onMidiIn(onIn);
  let lastLayer = '';
  useConsole.subscribe((s) => {
    if (useSurfaceSettings.getState().followPage) {
      const layer = focusedLayerId(s);
      if (layer !== lastLayer) {
        if (lastLayer) setBank(pageOffset(s, layer));
        lastLayer = layer;
      }
    }
    if (lives.length) scheduleRefresh();
  });
  // re-send everything when the ports open (surface plugged in, engine reconnected)
  let lastOpen = '';
  let lastBackend = useMidiIo.getState().backend;
  useMidiIo.subscribe((io) => {
    if (io.backend !== lastBackend) {
      lastBackend = io.backend;
      if (io.backend === 'native') {
        const n = useSurfaceSettings.getState().network;
        setNetworkMidi(n.enabled, n.name);
      }
    }
    const k = io.open.outputs.join('|');
    if (k !== lastOpen) {
      lastOpen = k;
      for (const l of lives) if (io.open.outputs.includes(l.cfg.output)) l.sent.clear();
      setTimeout(() => lives.forEach((l) => { send(l, l.proto.hello()); refresh(l, true); }), 200);
    }
  });
  setInterval(() => {
    if (!lives.length || typeof requestAnimationFrame === 'undefined') return;
    // follow the strips each surface shows for meters
    const want = new Set<string>();
    for (const l of lives) for (const r of stripsFor(l.cfg)) if (r) want.add(meterKey(r));
    for (const [k, off] of meterSubs) if (!want.has(k)) { off(); meterSubs.delete(k); levels.delete(k); }
    for (const k of want)
      if (!meterSubs.has(k)) meterSubs.set(k, registerMeter(k, (m) => levels.set(k, [m?.db ?? -120, m?.dbR ?? m?.db ?? -120])));
    for (const l of lives) send(l, l.proto.meters(stripsFor(l.cfg).map((r) => levels.get(meterKey(r)) ?? [-120, -120])));
  }, 100);
  setInterval(() => {
    for (const l of lives) send(l, l.proto.keepAlive());
    // the level readout returns to the v-pot value after a fader move
    if (lives.some((l) => l.showLevel.size)) scheduleRefresh();
  }, 1000);
}

onSurfaceSettings((text) => loadSurfaceSettings(text));

// browser: settings from local storage straight away (the app loads them from the engine)
try {
  if (typeof localStorage !== 'undefined' && localStorage.getItem('merge.surfaces')) loadSurfaceSettings(localStorage.getItem('merge.surfaces'));
} catch {
  /* storage unavailable */
}
