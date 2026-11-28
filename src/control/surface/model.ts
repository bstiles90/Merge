// Merge ⇄ surface: which strips a surface shows (banks of 8 over the console's pages), what it
// displays for them, and what its controls do to the console.

import { faderDbToPos, faderPosToDb, formatDb } from '../../core/mix';
import type { ConsoleState, StripRef } from '../../core/types';
import type { StripView, SurfaceView, VpotMode } from './types';

export const sameRef = (a: StripRef | null | undefined, b: StripRef | null | undefined) =>
  !!a && !!b && a.kind === b.kind && (a.kind === 'main' || (a as { id: string }).id === (b as { id: string }).id);

/** Every strip on the console's pages, in page order (each once; Main LR has the master fader). */
export function surfaceStrips(s: Pick<ConsoleState, 'layers'>): StripRef[] {
  const out: StripRef[] = [];
  for (const l of s.layers)
    for (const r of l.slots) if (r && r.kind !== 'main' && !out.some((x) => sameRef(x, r))) out.push(r);
  return out;
}

/** Where a page starts in the surface strip list (the surface follows the page on screen). */
export function pageOffset(s: Pick<ConsoleState, 'layers'>, layerId: string): number {
  const list = surfaceStrips(s);
  const page = s.layers.find((l) => l.id === layerId);
  const first = page?.slots.find((r) => r && r.kind !== 'main');
  const i = first ? list.findIndex((x) => sameRef(x, first)) : -1;
  return Math.max(0, i);
}

interface StripData {
  name: string;
  faderDb: number;
  mute: boolean;
  solo: boolean;
  rec: boolean;
  pan?: number;
  gainDb?: number;
}

export function stripData(s: ConsoleState, r: StripRef): StripData | null {
  if (r.kind === 'channel') {
    const c = s.channels.find((x) => x.id === r.id);
    return c ? { name: c.name, faderDb: c.faderDb, mute: c.mute, solo: c.solo, rec: c.recArm, pan: c.pan, gainDb: c.gainDb } : null;
  }
  if (r.kind === 'bus') {
    const b = s.buses.find((x) => x.id === r.id);
    return b ? { name: b.name, faderDb: b.faderDb, mute: b.mute, solo: b.solo, rec: false } : null;
  }
  if (r.kind === 'dca') {
    const d = s.dcas.find((x) => x.id === r.id);
    return d ? { name: d.name, faderDb: d.faderDb, mute: !!(d as { mute?: boolean }).mute, solo: false, rec: false } : null;
  }
  return { name: 'Main LR', faderDb: s.main.faderDb, mute: !!(s.main as { mute?: boolean }).mute, solo: false, rec: false };
}

const panLabel = (p: number) => (Math.abs(p) < 0.01 ? '  C' : p < 0 ? `L${Math.round(-p * 100)}` : `R${Math.round(p * 100)}`);
const GAIN_MIN = -24;
const GAIN_MAX = 48;

/** What 8 surface strips show for console strips `refs` (null = nothing there). */
export function buildView(s: ConsoleState, refs: (StripRef | null)[], mode: VpotMode, touched?: Set<number>, showValueFor?: Set<number>): SurfaceView {
  const strips: StripView[] = refs.map((r, i) => {
    const d = r ? stripData(s, r) : null;
    if (!r || !d) return { present: false, name: '', value: '', fader: 0, mute: false, solo: false, select: false, rec: false, ring: { kind: 'pan', v: 0 } };
    const level = formatDb(d.faderDb).replace('-∞', '-inf');
    // second line: the fader level while it's touched, otherwise what the v-pot controls
    const vpotValue = mode === 'gain' ? (d.gainDb !== undefined ? `${d.gainDb > 0 ? '+' : ''}${d.gainDb.toFixed(1)}` : '') : d.pan !== undefined ? panLabel(d.pan) : '';
    const value = touched?.has(i) || showValueFor?.has(i) || !vpotValue ? level : vpotValue;
    const ring: StripView['ring'] =
      mode === 'gain' ? { kind: 'level', v: d.gainDb !== undefined ? (d.gainDb - GAIN_MIN) / (GAIN_MAX - GAIN_MIN) : 0 } : { kind: 'pan', v: d.pan ?? 0 };
    return { present: true, name: d.name, value, fader: faderDbToPos(d.faderDb), mute: d.mute, solo: d.solo, select: sameRef(s.selected, r), rec: d.rec, ring };
  });
  return {
    strips,
    master: faderDbToPos(s.main.faderDb),
    playing: s.transport.playing,
    recording: s.transport.recording,
    loop: !!s.transport.loop?.on,
    mode,
  };
}

/** A v-pot turn: the new pan / gain (or null when that strip has none). */
export function turnVpot(d: StripData, mode: VpotMode, delta: number): { pan?: number; gainDb?: number } | null {
  if (mode === 'pan') {
    if (d.pan === undefined) return null;
    const p = Math.max(-1, Math.min(1, d.pan + delta * 0.02));
    return { pan: Math.abs(p) < 0.005 ? 0 : Math.round(p * 100) / 100 };
  }
  if (d.gainDb === undefined) return null;
  return { gainDb: Math.max(GAIN_MIN, Math.min(GAIN_MAX, Math.round((d.gainDb + delta * 0.5) * 2) / 2)) };
}

export const faderValueToDb = (v: number) => {
  const db = faderPosToDb(Math.max(0, Math.min(1, v)));
  return v <= 0.001 ? -Infinity : Math.round(db * 10) / 10;
};
