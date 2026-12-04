// Merge Intelligence: the tone mover, inside each group. The balance mover moves whole groups
// against each other; this moves the channels inside a group against each other so the group's
// tone comes toward the Sound Profile: a drum group missing body and crack with too much air is a
// snare too low under overheads too loud, and the fix is the snare up and the overheads down.
//
// Measured exactly as the Lab measures a reference stem (mi/analysis.py band_frames and
// tonal_shape): power in 9 octave bands (63 Hz to 16 kHz) from 4096-point frames of the mono sum,
// averaged over the time the group plays, with the overall level taken out (loudness-weighted,
// E^0.25, floor 1 %). The engine measures each channel's bands after its plugins and before its
// fader; the group's bands are the channels' bands times their gains now, so a move shows up at
// once without waiting for the average to catch up.
//
// The moves keep the group's level where it is (that's the balance mover's job) and only
// rebalance inside it: Gauss-Newton on the band shape, bands inside the profile's spread left
// alone, a pull toward no move, stereo pairs moved as one.

import type { Group, SoundProfile } from './balance';

export const TONE_BANDS = 9;
export const TONE_CENTRES = [63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const TONE_LABELS = ['63', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
/** each channel's tone offset: at most this far, at most this fast */
export const TONE_LIMIT_DB = 3;
export const TONE_RATE_DB_PER_S = 0.5;
/** the time the averages look back over, while the group plays (s) */
export const TONE_WINDOW_S = 15;
/** the group must have played this long before anything moves (s) */
export const TONE_MIN_ACTIVE_S = 6;

export interface ToneTarget {
  median: number[];
  iqr: number[];
  nRefs?: number;
}

/** The profile's tone for a group (from the references' stems), if it has one. */
export function toneTarget(p: SoundProfile, g: Group): ToneTarget | undefined {
  const t = (p as { tonal?: Record<string, { shape_dB?: { median?: number[]; iqr?: number[] }; nRefs?: number }> }).tonal?.[g];
  const m = t?.shape_dB?.median;
  if (!m || m.length !== TONE_BANDS || !m.every(Number.isFinite)) return undefined;
  const iqr = t?.shape_dB?.iqr && t.shape_dB.iqr.length === TONE_BANDS ? t.shape_dB.iqr : new Array(TONE_BANDS).fill(3);
  return { median: m, iqr, nRefs: t?.nRefs };
}

const db = (p: number) => 10 * Math.log10(Math.max(p, 1e-20));

/** The Lab's band weights (specific-loudness-like: E^0.25, normalised, floor 1 %). */
export function loudnessWeights(eDb: number[]): number[] {
  const w = eDb.map((e) => Math.pow(Math.pow(10, (Number.isFinite(e) ? e : -200) / 10), 0.25));
  const s = Math.max(w.reduce((a, b) => a + b, 0), 1e-20);
  return w.map((x) => Math.max(x / s, 0.01));
}

/** The Lab's tonal shape: band levels (dB) with the loudness-weighted level taken out. */
export function tonalShape(eDb: number[]): number[] {
  const w = loudnessWeights(eDb);
  const ws = w.reduce((a, b) => a + b, 0);
  const lvl = w.reduce((a, x, i) => a + x * eDb[i], 0) / ws;
  return eDb.map((e) => e - lvl);
}

/** One unit the solver moves: a channel, or a stereo pair moved as one. */
export interface ToneUnit {
  ids: string[];
  /** its band powers into the group now (its gains included), linear */
  bands: number[];
  /** held by the engineer (fader just moved): counts, but doesn't move */
  held?: boolean;
}

export interface ToneSolveOpts {
  /** pull toward no move */
  lambda?: number;
  /** how hard the group's level is kept where it is */
  levelWeight?: number;
  /** the largest move proposed at once (dB) */
  maxMove?: number;
}

/** The per-unit moves (dB) that bring the group's tone toward the aim, the group's level kept. */
export function solveTone(units: ToneUnit[], aim: number[], iqr: number[], opts: ToneSolveOpts = {}): number[] {
  const lambda = opts.lambda ?? 0.3, mu = opts.levelWeight ?? 20, maxMove = opts.maxMove ?? TONE_LIMIT_DB;
  const n = units.length;
  const x = new Array(n).fill(0);
  const free = units.map((u) => !u.held);
  if (free.filter(Boolean).length < 1 || n < 2) return x;
  const tol = iqr.map((q) => Math.max(1, 0.5 * q));
  const wb = iqr.map((q) => 1 / (1 + q / 2));
  for (let it = 0; it < 4; it++) {
    const g = x.map((v) => Math.pow(10, v / 10));
    const E = new Array(TONE_BANDS).fill(0);
    units.forEach((u, j) => u.bands.forEach((p, b) => (E[b] += p * g[j])));
    const L = E.map(db);
    const shape = tonalShape(L);
    const w = loudnessWeights(L);
    const ws = w.reduce((a, c) => a + c, 0);
    const wn = w.map((c) => c / ws);
    // F[b][j]: unit j's share of band b; d shape_b / d x_j = F[b][j] - sum_k wn_k F[k][j]
    const F = E.map((e, b) => units.map((u, j) => (e > 0 ? (u.bands[b] * g[j]) / e : 0)));
    const lvl = units.map((_, j) => F.reduce((a, row, k) => a + wn[k] * row[j], 0));
    const J = F.map((row) => row.map((f, j) => f - lvl[j]));
    // residual: only what lies outside each band's tolerance
    const r = shape.map((s, b) => {
      const e = aim[b] - s;
      return Math.sign(e) * Math.max(0, Math.abs(e) - tol[b]);
    });
    if (it === 0 && r.every((v) => v === 0)) return x;
    // normal equations for the step d: (J'WJ + lambda I + mu l l') d = J'W r - lambda x - mu l (l.x)
    const lx = lvl.reduce((a, l, j) => a + l * x[j], 0);
    const A = Array.from({ length: n }, () => new Array(n).fill(0));
    const rhs = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < n; k++) {
        let s = 0;
        for (let b = 0; b < TONE_BANDS; b++) s += J[b][i] * wb[b] * J[b][k];
        A[i][k] = s + mu * lvl[i] * lvl[k] + (i === k ? lambda : 0);
      }
      let s = 0;
      for (let b = 0; b < TONE_BANDS; b++) s += J[b][i] * wb[b] * r[b];
      rhs[i] = s - lambda * x[i] - mu * lvl[i] * lx;
      if (!free[i]) { A[i].fill(0); A[i][i] = 1; rhs[i] = 0; }
    }
    for (let i = 0; i < n; i++) if (!free[i]) for (let k = 0; k < n; k++) if (k !== i) A[k][i] = 0;
    const d = gauss(A, rhs);
    for (let j = 0; j < n; j++) x[j] = Math.max(-maxMove, Math.min(maxMove, x[j] + d[j]));
  }
  return x.map((v) => (Math.abs(v) < 0.3 ? 0 : Math.round(v * 10) / 10));
}

function gauss(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c] || 1e-9;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / d;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / (row[i] || 1e-9));
}

export interface ToneChannelFeed {
  id: string;
  group?: Group;
  /** its gain after its plugins now (fader, DCAs, mute, bus path, Intelligence's offsets), linear */
  post: number;
  /** its stereo partner, moved with it */
  partner?: string;
  held?: boolean;
}

export interface ToneGroupView {
  g: Group;
  /** seconds of playing time in the average */
  activeS: number;
  /** the group's tone now, the profile's, and what it aims at (blend with the engineer's own) */
  now?: number[];
  target?: number[];
  aim?: number[];
  iqr?: number[];
  /** dB each channel would move now (Watch shows it; Ride makes it, slowly) */
  moves: Record<string, number>;
  /** why nothing moves, when nothing does */
  note?: string;
}

/** Feed it the engine's tone frames; every second it works out each group's per-channel moves.
 *  Pure: the caller applies them. */
export class ToneMover {
  /** per channel: band power before its fader, averaged over the time its group plays */
  private avg = new Map<string, number[]>();
  private activeS = new Map<Group, number>();
  private baseline = new Map<Group, { sum: number[]; n: number }>();
  betaOverride?: number;
  constructor(public profile: SoundProfile) {}

  /** One tone frame (the engine sends about 7 a second): each channel's band powers before its
   *  fader (or null), and which groups are playing. dtS is the time it covers. */
  addFrame(tb: (number[] | null)[], feeds: ToneChannelFeed[], active: (g: Group) => boolean, dtS: number) {
    const a = Math.min(1, dtS / TONE_WINDOW_S);
    const seen = new Set<Group>();
    for (const f of feeds) {
      if (!f.group || !active(f.group)) continue;
      const i = Number(f.id.slice(2)) - 1;
      const b = tb[i];
      if (!b || b.length !== TONE_BANDS) continue;
      const prev = this.avg.get(f.id);
      // until the window has filled, a plain running mean (so the start isn't biased toward zero)
      const t = this.activeS.get(f.group) ?? 0;
      const k = Math.max(a, dtS / Math.max(dtS, t + dtS));
      this.avg.set(f.id, prev ? prev.map((p, j) => p + k * (b[j] - p)) : [...b]);
      seen.add(f.group);
    }
    for (const g of seen) this.activeS.set(g, (this.activeS.get(g) ?? 0) + dtS);
  }

  evaluate(feeds: ToneChannelFeed[], maxMove = TONE_LIMIT_DB): ToneGroupView[] {
    const beta = this.betaOverride ?? this.profile.settings?.baselineBlend_beta ?? 0.5;
    const byGroup = new Map<Group, ToneChannelFeed[]>();
    for (const f of feeds) if (f.group) byGroup.set(f.group, [...(byGroup.get(f.group) ?? []), f]);
    const out: ToneGroupView[] = [];
    for (const [g, fs] of byGroup) {
      const activeS = this.activeS.get(g) ?? 0;
      const target = toneTarget(this.profile, g);
      const view: ToneGroupView = { g, activeS, moves: {} };
      out.push(view);
      if (!target) { view.note = 'the profile has no tone for this group (no stem for it)'; continue; }
      // units: channels, stereo pairs as one
      const units: ToneUnit[] = [];
      const done = new Set<string>();
      for (const f of fs) {
        if (done.has(f.id)) continue;
        const ids = [f.id];
        const p = f.partner ? fs.find((x) => x.id === f.partner) : undefined;
        if (p) ids.push(p.id);
        ids.forEach((id) => done.add(id));
        const bands = new Array(TONE_BANDS).fill(0);
        let any = false;
        for (const id of ids) {
          const av = this.avg.get(id);
          const post = fs.find((x) => x.id === id)!.post;
          if (!av) continue;
          any = true;
          av.forEach((v, j) => (bands[j] += v * post * post));
        }
        if (any) units.push({ ids, bands, held: ids.some((id) => fs.find((x) => x.id === id)!.held) });
      }
      const E = new Array(TONE_BANDS).fill(0);
      units.forEach((u) => u.bands.forEach((v, j) => (E[j] += v)));
      const total = E.reduce((a, b) => a + b, 0);
      if (!(total > 0) || activeS < 1) { view.note = 'waiting for it to play'; continue; }
      const now = tonalShape(E.map(db));
      view.now = now;
      view.target = target.median;
      view.iqr = target.iqr;
      // the engineer's own tone, learned over the first evaluations once it has played a while
      const base = this.baseline.get(g) ?? { sum: new Array(TONE_BANDS).fill(0), n: 0 };
      if (activeS >= TONE_MIN_ACTIVE_S && base.n < 10) this.baseline.set(g, { sum: base.sum.map((s, j) => s + now[j]), n: base.n + 1 });
      const bl = this.baseline.get(g);
      view.aim = bl && bl.n ? target.median.map((t, j) => beta * t + (1 - beta) * (bl.sum[j] / bl.n)) : target.median;
      if (activeS < TONE_MIN_ACTIVE_S) { view.note = 'listening'; continue; }
      // units that add almost nothing (muted, silent) are left out
      const live = units.filter((u) => u.bands.reduce((a, b) => a + b, 0) > 0.01 * total);
      if (live.length < 2) { view.note = 'one channel: its tone is up to its EQ, not its fader'; continue; }
      const x = solveTone(live, view.aim, target.iqr, { maxMove });
      live.forEach((u, j) => { if (x[j]) for (const id of u.ids) view.moves[id] = x[j]; });
    }
    return out;
  }
}

/** One second of riding the channels' tone offsets: part of the way toward each proposed move,
 *  at most 0.5 dB a second, never past ±3 dB. */
export function toneRideStep(offsets: Record<string, number>, moves: Record<string, number>, dtS = 1, limit = TONE_LIMIT_DB, rate = TONE_RATE_DB_PER_S): Record<string, number> {
  const out = { ...offsets };
  for (const [id, move] of Object.entries(moves)) {
    const step = Math.max(-rate * dtS, Math.min(rate * dtS, 0.5 * move));
    out[id] = Math.round(Math.max(-limit, Math.min(limit, (out[id] ?? 0) + step)) * 100) / 100;
  }
  return out;
}
