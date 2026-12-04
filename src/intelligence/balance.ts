// Merge Intelligence: the balance mover. It compares how loud each group of the mix (Vocals,
// Drums, Bass, Guitars, Keys, Synths) sits against the others with a Sound Profile from the
// Intelligence Lab, and proposes (Watch) or makes (Ride) group fader offsets to bring the mix
// toward it, applied to every channel of the group at once, like a DCA.
//
// Measured exactly as the Lab measures references (research/intelligence/mi): K-weighted 100 ms
// block power, 3 s short-term loudness, group activity against the program and the group's own
// idle floor with hold times, and the arrangement's density (sparse / medium / full) from the
// share of groups playing. The profile's targets are each pair's co-active short-term loudness
// difference by density; the controller aims at a blend of the profile and the engineer's own
// balance when it started (the profile's baselineBlend_beta, 0.5 by default).

export const GROUPS = ['vocals', 'drums', 'bass', 'guitars', 'keys', 'synths'] as const;
export type Group = (typeof GROUPS)[number];
export const GROUP_LABEL: Record<Group, string> = { vocals: 'Vocals', drums: 'Drums', bass: 'Bass', guitars: 'Guitars', keys: 'Keys', synths: 'Synths' };

/** The Lab's keyword rules (mi/layout.py ROLE_KEYWORDS): checked in order, first match wins. */
const ROLE_KEYWORDS: [Group, string[]][] = [
  ['drums', ['drum', 'kit', 'kick', 'snare', 'tom', 'overhead', 'oh', 'cymbal', 'hat', 'hihat', 'perc', 'room']],
  ['bass', ['bass', 'sub']],
  ['guitars', ['guitar', 'gtr', 'eg', 'ag', 'electric', 'acoustic']],
  ['synths', ['synth', 'pad', 'arp']],
  ['keys', ['piano', 'key', 'organ', 'rhodes', 'wurli']],
  ['vocals', ['vocal', 'vox', 'voice', 'lead', 'lv', 'bgv', 'bv', 'choir', 'sing']],
  ['synths', ['atmos', 'ambient', 'swell', 'drone', 'string', 'other', 'track', 'loop']],
  ['keys', ['ep', 'instrument']],
];

/** The group a name suggests (a bus or channel name), or undefined. */
/** Not part of the music (the Lab's NOT_MUSIC): click, guide / cue vocals, count-ins, timecode. */
const NOT_MUSIC = ['click', 'clk', 'metronome', 'guide', 'cue', 'talkback', 'timecode', 'smpte'];
const NOT_MUSIC_WORDS = new Set(['count', 'countin', 'countoff', 'ltc', 'mtc']);

export function groupFromName(name: string): Group | undefined {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((w) => NOT_MUSIC.some((k) => w.startsWith(k)) || NOT_MUSIC_WORDS.has(w))) return undefined;
  for (const [g, keys] of ROLE_KEYWORDS) if (words.some((w) => keys.some((k) => w.startsWith(k)))) return g;
  return undefined;
}

export interface ChannelLike {
  id: string;
  name: string;
  routes?: string[];
  /** set by the engineer: a group, or 'none' (left out) */
  intelGroup?: string;
}

/** The group a channel belongs to: the engineer's choice, else the group bus it's assigned to
 *  (Drums, Electrics, Keys, Vocals...), else its own name (a bass with no bus). FX buses and
 *  speech mics match nothing and are left out. */
export function groupOf(ch: ChannelLike, busName: (id: string) => string | undefined): Group | undefined {
  if (ch.intelGroup === 'none') return undefined;
  if (ch.intelGroup && (GROUPS as readonly string[]).includes(ch.intelGroup)) return ch.intelGroup as Group;
  for (const b of ch.routes ?? []) {
    const n = busName(b);
    const g = n ? groupFromName(n) : undefined;
    if (g) return g;
  }
  return groupFromName(ch.name);
}

// ------------------------------------------------------------------ the Sound Profile
export interface PairTarget { median: number; p25: number; p75: number; iqr?: number; n?: number }
export interface SoundProfile {
  schema?: string;
  name: string;
  groups: string[];
  balance: Record<string, { byDensity: Partial<Record<Density | 'all', PairTarget>>; nRefs?: number; confidence?: number }>;
  settings?: { baselineBlend_beta?: number; minRefsForAssist?: number };
  references?: unknown[];
}

/** Read a Lab Sound Profile (JSON text); throws with a plain message if it isn't one. */
export function parseProfile(text: string): SoundProfile {
  const p = JSON.parse(text);
  if (!p || typeof p !== 'object' || !p.balance || !Array.isArray(p.groups)) throw new Error('Not a Sound Profile from the Intelligence Lab');
  return p as SoundProfile;
}

export type Density = 'sparse' | 'medium' | 'full';
export const densityClass = (nActive: number, nGroups: number): Density => {
  const f = nActive / Math.max(1, nGroups);
  return f <= 0.4 ? 'sparse' : f >= 0.8 ? 'full' : 'medium';
};

/** a's target loudness above b at this density (or overall), from the profile in either order */
export function pairTarget(p: SoundProfile, a: Group, b: Group, d: Density): { t: PairTarget; conf: number } | undefined {
  const fwd = p.balance[`${a}|${b}`];
  const rev = p.balance[`${b}|${a}`];
  const e = fwd ?? rev;
  if (!e) return undefined;
  const t0 = e.byDensity[d] ?? e.byDensity.all;
  if (!t0) return undefined;
  const t = fwd ? t0 : { median: -t0.median, p25: -t0.p75, p75: -t0.p25 };
  return { t, conf: e.confidence ?? 0.6 };
}

// ------------------------------------------------------------------ measuring
/** The Lab's activity thresholds (mi/analysis.py ACTIVITY_DEFAULTS). */
const ACTIVITY: Record<Group, { rel: number; abs: number; margin: number; on: number; off: number }> = {
  vocals: { rel: -25, abs: -60, margin: 10, on: 0.3, off: 1.5 },
  drums: { rel: -30, abs: -60, margin: 8, on: 0.2, off: 2.0 },
  bass: { rel: -30, abs: -60, margin: 8, on: 0.3, off: 2.0 },
  guitars: { rel: -30, abs: -60, margin: 8, on: 0.3, off: 1.5 },
  keys: { rel: -30, abs: -60, margin: 8, on: 0.3, off: 2.0 },
  synths: { rel: -30, abs: -60, margin: 8, on: 0.3, off: 2.0 },
};
const BLOCK_MS = 100;
const lufs = (ms: number) => (ms > 0 ? -0.691 + 10 * Math.log10(ms) : -Infinity);
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const pct = (a: number[], q: number) => {
  const v = a.filter(Number.isFinite).sort((x, y) => x - y);
  if (!v.length) return -Infinity;
  return v[Math.min(v.length - 1, Math.max(0, Math.round(q * (v.length - 1))))];
};

class GroupMeter {
  blocks: number[] = []; // K-weighted power per 100 ms block, newest last (up to 60 s)
  moms: number[] = []; // momentary loudness per block (400 ms), up to 60 s
  active = false;
  private run = 0;
  constructor(readonly g: Group) {}
  push(p: number) {
    this.blocks.push(p);
    if (this.blocks.length > 600) this.blocks.shift();
    this.moms.push(lufs(mean(this.blocks.slice(-4))));
    if (this.moms.length > 600) this.moms.shift();
  }
  get st() {
    return lufs(mean(this.blocks.slice(-30)));
  }
  get mom() {
    return this.moms[this.moms.length - 1] ?? -Infinity;
  }
  /** the Lab's three-part activity test with hold times, one 100 ms block at a time */
  update(progMom: number) {
    const a = ACTIVITY[this.g];
    const m = this.mom;
    const floor = pct(this.moms, 0.05), med = pct(this.moms, 0.5);
    const hasIdle = isFinite(floor) && isFinite(med) && med - floor > 2 * a.margin && floor > a.abs;
    const raw = m > a.abs && m > progMom + a.rel && (!hasIdle || m > floor + a.margin);
    if (raw !== this.active) {
      this.run++;
      if ((raw && this.run >= Math.max(1, Math.round((a.on * 1000) / BLOCK_MS))) || (!raw && this.run >= Math.max(1, Math.round((a.off * 1000) / BLOCK_MS)))) {
        this.active = raw;
        this.run = 0;
      }
    } else this.run = 0;
  }
}

export interface ChannelFeed {
  id: string;
  group?: Group;
  /** the channel's gain after its plugins: fader, DCAs, mute and Intelligence's own offset (linear) */
  post: number;
}

export interface PairView {
  a: Group;
  b: Group;
  /** a's short-term loudness above b's now (LU) */
  now: number;
  /** the profile's target, and the blend the controller aims at (profile and the engineer's own balance) */
  target: number;
  aim: number;
  /** the profile's middle 50 % */
  p25: number;
  p75: number;
}

export interface BalanceView {
  density: Density;
  groups: { g: Group; st: number; active: boolean; members: number }[];
  pairs: PairView[];
  /** dB each group would move now to get closer (Watch shows it; Ride makes it, slowly) */
  proposal: Partial<Record<Group, number>>;
}

/** Feed it meter frames; it keeps each group's loudness and activity, and every second works out
 *  the group moves that bring the mix toward the profile. Pure: the caller applies them. */
export class BalanceMover {
  private meters = new Map<Group, GroupMeter>();
  private acc = new Map<Group, number>();
  private accMs = 0;
  private progAcc: number[] = [];
  /** the engineer's own balance per pair, learned over the first ~10 s the pair plays together */
  private baseline = new Map<string, { sum: number; n: number }>();
  /** how far toward the profile it aims (0..1), instead of the profile's own setting */
  betaOverride?: number;
  constructor(public profile: SoundProfile) {}

  /** One meter frame: each channel's K-weighted power after its plugins (before its fader) and
   *  the program's momentary loudness. Returns true when a 100 ms block was completed. */
  addFrame(kpow: Record<string, number>, feeds: ChannelFeed[], dtMs: number, progMomLufs: number): boolean {
    for (const f of feeds) {
      const kp = kpow[f.id];
      if (!f.group || kp === undefined || kp < 0) continue;
      this.acc.set(f.group, (this.acc.get(f.group) ?? 0) + kp * f.post * f.post * dtMs);
      if (!this.meters.has(f.group)) this.meters.set(f.group, new GroupMeter(f.group));
    }
    this.progAcc.push(progMomLufs);
    this.accMs += dtMs;
    if (this.accMs < BLOCK_MS) return false;
    const prog = Math.max(...this.progAcc.filter(Number.isFinite), -Infinity);
    for (const [g, m] of this.meters) {
      m.push((this.acc.get(g) ?? 0) / this.accMs);
      m.update(prog);
    }
    this.acc.clear();
    this.progAcc = [];
    this.accMs = 0;
    return true;
  }

  /** whether a group is playing now (the Lab's activity test) */
  isActive(g: Group): boolean {
    return this.meters.get(g)?.active ?? false;
  }

  /** where the mix stands against the profile, and the group moves that get it closer */
  evaluate(counts: Partial<Record<Group, number>>): BalanceView {
    const present = GROUPS.filter((g) => this.meters.has(g) && (counts[g] ?? 0) > 0);
    const active = present.filter((g) => this.meters.get(g)!.active && isFinite(this.meters.get(g)!.st));
    const density = densityClass(active.length, present.length);
    const beta = this.betaOverride ?? this.profile.settings?.baselineBlend_beta ?? 0.5;
    const pairs: PairView[] = [];
    for (let i = 0; i < active.length; i++)
      for (let j = i + 1; j < active.length; j++) {
        const a = active[i], b = active[j];
        const pt = pairTarget(this.profile, a, b, density);
        if (!pt) continue;
        const now = this.meters.get(a)!.st - this.meters.get(b)!.st;
        const key = `${a}|${b}`;
        const base = this.baseline.get(key) ?? { sum: 0, n: 0 };
        if (base.n < 10) this.baseline.set(key, { sum: base.sum + now, n: base.n + 1 });
        const bl = (this.baseline.get(key)!.sum) / this.baseline.get(key)!.n;
        pairs.push({ a, b, now, target: pt.t.median, aim: beta * pt.t.median + (1 - beta) * bl, p25: pt.t.p25, p75: pt.t.p75 });
      }
    return {
      density,
      groups: present.map((g) => ({ g, st: this.meters.get(g)!.st, active: this.meters.get(g)!.active, members: counts[g] ?? 0 })),
      pairs,
      proposal: solveMoves(active, pairs, this.profile),
    };
  }
}

/** The smallest group moves (dB) that bring each playing pair toward its aim: weighted least
 *  squares on the pair differences, a pull toward no move at all (so nothing wanders), and pairs
 *  already inside the profile's middle 50 % and within 1 LU of the aim left alone. */
export function solveMoves(active: Group[], pairs: PairView[], profile: SoundProfile): Partial<Record<Group, number>> {
  const n = active.length;
  if (n < 2 || !pairs.length) return {};
  const idx = new Map(active.map((g, i) => [g, i] as const));
  const A = Array.from({ length: n }, () => new Array(n).fill(0));
  const rhs = new Array(n).fill(0);
  const lambda = 0.15;
  for (let i = 0; i < n; i++) A[i][i] += lambda;
  let any = false;
  for (const p of pairs) {
    const err = p.now - p.aim; // want (x_a - x_b) = -err
    const inBand = p.now >= p.p25 && p.now <= p.p75 && Math.abs(err) <= 1;
    if (inBand) continue;
    const conf = pairTarget(profile, p.a, p.b, 'medium')?.conf ?? 0.6;
    const w = conf;
    const ia = idx.get(p.a)!, ib = idx.get(p.b)!;
    A[ia][ia] += w; A[ib][ib] += w; A[ia][ib] -= w; A[ib][ia] -= w;
    rhs[ia] += -w * err; rhs[ib] += w * err;
    any = true;
  }
  if (!any) return {};
  const x = gauss(A, rhs);
  const out: Partial<Record<Group, number>> = {};
  active.forEach((g, i) => { if (Math.abs(x[i]) >= 0.25) out[g] = Math.round(x[i] * 10) / 10; });
  return out;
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

// ------------------------------------------------------------------ riding
export const RIDE_LIMIT_DB = 4;
export const RIDE_RATE_DB_PER_S = 1;

/** How far Intelligence may go (each limit and rate per second): Normal for services, Wide and
 *  Max for finding out how corrective it can be. */
export type IntelRange = 'normal' | 'wide' | 'max';
export const INTEL_RANGES: Record<IntelRange, { label: string; group: [number, number]; tone: [number, number]; fx: [number, number] }> = {
  normal: { label: 'Normal', group: [4, 1], tone: [3, 0.5], fx: [4, 1] },
  wide: { label: 'Wide', group: [8, 2], tone: [6, 1], fx: [8, 2] },
  max: { label: 'Max', group: [12, 3], tone: [9, 1.5], fx: [12, 3] },
};

/** One second of riding: each group's offset moves part of the way toward its proposed move, at
 *  most 1 dB, and never past ±4 dB. Groups not playing hold where they are. */
export function rideStep(offsets: Partial<Record<Group, number>>, proposal: Partial<Record<Group, number>>, dtS = 1, limit = RIDE_LIMIT_DB, rate = RIDE_RATE_DB_PER_S): Partial<Record<Group, number>> {
  const out = { ...offsets };
  for (const [g, move] of Object.entries(proposal) as [Group, number][]) {
    const step = Math.max(-rate * dtS, Math.min(rate * dtS, 0.5 * move));
    out[g] = Math.round(Math.max(-limit, Math.min(limit, (out[g] ?? 0) + step)) * 100) / 100;
  }
  return out;
}
