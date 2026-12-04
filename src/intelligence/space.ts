// Merge Intelligence: the space mover. How wide and how wet each group is while it plays, against
// the Sound Profile's stems (which carry their reverb, delays, doubles and panning), and the move
// on that group's FX returns that gets it closer.
//
// Measured exactly as the Lab measures a stem (mi/analysis.py space_measures), on chunks of 200
// playing 100 ms blocks:
//   width     side energy (L-R)/2 over mid (L+R)/2, dB (floor -40): reverb and wide doubles raise it
//   gap fill  p10 - p90 of block levels (silence counted 60 dB under), dB: reverb fills the gaps
// Live, a group is its group bus (after its fader) plus the FX returns it feeds (each after its
// own fader and whatever bus it goes through). Dry and wet are kept apart block by block, so the
// measures can be worked out for any FX level without waiting: the move is the FX level that
// brings both closest to the aim, with a pull toward no move.

import type { Group, SoundProfile } from './balance';

export const SPACE_CHUNK = 200;
export const WIDTH_FLOOR_DB = -40;
export const GAP_FLOOR_DB = 60;
const BLOCK_MS = 100;

export interface SpaceRange {
  median: number;
  p25: number;
  p75: number;
}
export interface SpaceTarget {
  width: SpaceRange;
  gapFill: SpaceRange;
  nRefs?: number;
}

/** The profile's width and tail for a group, if it has them (profiles from Lab 0.6 on). */
export function spaceTarget(p: SoundProfile, g: Group): SpaceTarget | undefined {
  const s = (p as { space?: Record<string, { width_dB?: SpaceRange; gapFill_dB?: SpaceRange; nRefs?: number }> }).space?.[g];
  if (!s?.width_dB || !s.gapFill_dB || !Number.isFinite(s.width_dB.median) || !Number.isFinite(s.gapFill_dB.median)) return undefined;
  return { width: s.width_dB, gapFill: s.gapFill_dB, nRefs: s.nRefs };
}

/** One 100 ms block of a group: dry (its bus) and wet (its FX returns) mid / side mean squares. */
export interface SpaceBlock {
  dm: number;
  ds: number;
  wm: number;
  ws: number;
}

const pct = (v: number[], q: number) => {
  const a = [...v].sort((x, y) => x - y);
  // numpy's default (linear) percentile
  const r = q * (a.length - 1), i = Math.floor(r), f = r - i;
  return i + 1 < a.length ? a[i] * (1 - f) + a[i + 1] * f : a[i];
};

/** Width and gap fill of the blocks with the wet part scaled by `wetDb`. */
export function spaceMeasures(blocks: SpaceBlock[], wetDb = 0): { width: number; gapFill: number } {
  const a = Math.pow(10, wetDb / 10);
  let M = 0, S = 0;
  const lv: number[] = [];
  for (const b of blocks) {
    const m = b.dm + a * b.wm, s = b.ds + a * b.ws;
    M += m;
    S += s;
    lv.push(10 * Math.log10(m + s + 1e-30));
  }
  const width = Math.max(WIDTH_FLOOR_DB, 10 * Math.log10(Math.max(S, 1e-30) / Math.max(M, 1e-30)));
  const top = pct(lv, 0.9);
  const gapFill = pct(lv.map((x) => Math.max(x, top - GAP_FLOOR_DB)), 0.1) - top;
  return { width, gapFill };
}

/** The FX level change (dB) that brings width and gap fill closest to the aim: each measure only
 *  counts outside its tolerance, scaled by it; a pull toward no move. */
export function solveSpace(blocks: SpaceBlock[], aim: { width: number; gapFill: number }, tol: { width: number; gapFill: number }, maxMove: number): number {
  if (!blocks.some((b) => b.wm + b.ws > 0)) return 0;
  const cost = (x: number) => {
    const m = spaceMeasures(blocks, x);
    const dw = Math.max(0, Math.abs(m.width - aim.width) - tol.width) / Math.max(1, tol.width);
    const dg = Math.max(0, Math.abs(m.gapFill - aim.gapFill) - tol.gapFill) / Math.max(1, tol.gapFill);
    return dw * dw + dg * dg + 0.002 * x * x;
  };
  const c0 = cost(0);
  if (c0 <= 0.002 * 0) return 0;
  let best = 0, bc = c0;
  for (let x = -maxMove; x <= maxMove + 1e-9; x += 0.5) {
    const c = cost(x);
    if (c < bc - 1e-9) { bc = c; best = x; }
  }
  return Math.abs(best) < 0.5 ? 0 : best;
}

/** What makes up a group live: its group bus, and the FX returns it feeds (with the gain each
 *  meets after it, e.g. an FX bus they all go through). */
export interface SpaceFeed {
  g: Group;
  dry: { bus: number; gain: number }[];
  wet: { bus: number; gain: number; id: string }[];
}

export interface SpaceGroupView {
  g: Group;
  /** the FX returns it rides */
  fx: string[];
  /** playing blocks gathered (200 needed) */
  blocks: number;
  now?: { width: number; gapFill: number };
  target?: SpaceTarget;
  aim?: { width: number; gapFill: number };
  /** dB on all its FX returns (Watch shows it; Ride makes it, slowly) */
  move?: number;
  note?: string;
}

/** Feed it the engine's bus mid / side with every meter frame; every second it works out each
 *  group's FX move. Pure: the caller applies them. */
export class SpaceMover {
  private acc = new Map<Group, SpaceBlock>();
  private accMs = 0;
  private hist = new Map<Group, SpaceBlock[]>();
  private baseline = new Map<Group, { w: number; g: number; n: number }>();
  betaOverride?: number;
  constructor(public profile: SoundProfile) {}

  addFrame(bs: (number[] | -1 | null)[], feeds: SpaceFeed[], active: (g: Group) => boolean, dtMs: number) {
    const get = (i: number) => {
      const v = bs[i];
      return Array.isArray(v) && v[0] >= 0 ? v : [0, 0];
    };
    for (const f of feeds) {
      const a = this.acc.get(f.g) ?? { dm: 0, ds: 0, wm: 0, ws: 0 };
      for (const d of f.dry) { const [m, s] = get(d.bus); a.dm += m * d.gain * d.gain * dtMs; a.ds += s * d.gain * d.gain * dtMs; }
      for (const w of f.wet) { const [m, s] = get(w.bus); a.wm += m * w.gain * w.gain * dtMs; a.ws += s * w.gain * w.gain * dtMs; }
      this.acc.set(f.g, a);
    }
    this.accMs += dtMs;
    if (this.accMs < BLOCK_MS) return;
    for (const [g, a] of this.acc) {
      if (!active(g)) continue;
      const h = this.hist.get(g) ?? [];
      h.push({ dm: a.dm / this.accMs, ds: a.ds / this.accMs, wm: a.wm / this.accMs, ws: a.ws / this.accMs });
      if (h.length > SPACE_CHUNK) h.shift();
      this.hist.set(g, h);
    }
    this.acc.clear();
    this.accMs = 0;
  }

  /** A move was just made on a group's FX (dB): the stored wet blocks follow, so the next
   *  evaluation doesn't ask for it again. */
  applied(g: Group, db: number) {
    const a = Math.pow(10, db / 10);
    for (const b of this.hist.get(g) ?? []) { b.wm *= a; b.ws *= a; }
  }

  evaluate(feeds: SpaceFeed[], maxMove: number): SpaceGroupView[] {
    const beta = this.betaOverride ?? this.profile.settings?.baselineBlend_beta ?? 0.5;
    return feeds.map((f) => {
      const h = this.hist.get(f.g) ?? [];
      const v: SpaceGroupView = { g: f.g, fx: f.wet.map((w) => w.id), blocks: h.length };
      const t = spaceTarget(this.profile, f.g);
      if (!t) { v.note = 'the profile has no width or tail for this group (rebuild it in the Lab)'; return v; }
      v.target = t;
      if (!f.dry.length) { v.note = 'its channels go to no group bus, so its width can’t be measured'; return v; }
      if (h.length < 20) { v.note = 'waiting for it to play'; return v; }
      v.now = spaceMeasures(h);
      if (h.length < SPACE_CHUNK) { v.note = 'listening'; return v; }
      const base = this.baseline.get(f.g) ?? { w: 0, g: 0, n: 0 };
      if (base.n < 10) this.baseline.set(f.g, { w: base.w + v.now.width, g: base.g + v.now.gapFill, n: base.n + 1 });
      const bl = this.baseline.get(f.g)!;
      v.aim = { width: beta * t.width.median + (1 - beta) * (bl.w / bl.n), gapFill: beta * t.gapFill.median + (1 - beta) * (bl.g / bl.n) };
      if (!f.wet.length) { v.note = 'it feeds no FX returns'; return v; }
      const tol = { width: Math.max(1, (t.width.p75 - t.width.p25) / 2), gapFill: Math.max(1, (t.gapFill.p75 - t.gapFill.p25) / 2) };
      v.move = solveSpace(h, v.aim, tol, maxMove);
      return v;
    });
  }
}
