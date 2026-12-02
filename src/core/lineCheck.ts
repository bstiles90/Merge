// Line check: set each channel's gain so its source reaches its plugins at the level they were
// built for, whatever the preamps were set to this week. The show's plugins (compressors,
// de-essers, Trackspacer...) were tuned for a certain level going in; the preamp on the stage box
// changes week to week, so Merge re-trims every channel during the line check.
//
// Check: sources are checked one at a time. Every 400 ms Merge looks at each channel's level
// before its gain; the channel being checked is the one furthest above its own expected level
// (by at least 6 dB: the others only carry bleed). After 8 s of it playing, its gain is set so
// its loud parts peak at its target (the 90th percentile of its 400 ms peaks, so one stray
// transient doesn't decide it) and the channel is done. Targets are peak levels, the same as the
// meters show; and no gain is set that would take the loudest peak heard above -1 dBFS.
//
// Full band: every channel listens at once (the band plays and people sing). Each channel counts
// every moment it has signal and sets its gain from the top of its range (the 95th percentile of
// its peaks: stretches where it only carries bleed sit lower), after 20 s of signal. Close mics,
// DIs and playback come out well; toms and overheads, mostly bleed, are worth checking on their own.
//
// Learn: the targets come from a check or a service that was gained right: while it plays (a
// virtual-soundcheck recording, or live), each channel's peaks after gain are collected while it
// plays, and their 90th percentile becomes the target.

export const WINDOW_MS = 400;
/** 400 ms windows of a source playing before a channel is done (8 s) */
export const NEEDED_WINDOWS = 20;
/** full band: windows of signal before a channel is done (20 s) */
export const BAND_WINDOWS = 50;
/** checking: a source must be at least this loud (average, before gain) to count; room noise and
 *  stage wash on an idle mic sit below it, so they're never taken for the source being checked */
export const CHECK_SIGNAL_DB = -55;
/** how far ahead of every other channel the one being checked must be */
export const MARGIN_DB = 6;
/** below this (before gain) nothing is playing */
export const MIN_SIGNAL_DB = -60;
/** a source peaking this high before gain is clipping at the preamp: no gain in Merge can undo that */
export const CLIP_DB = -1;
/** line check never sets a gain that takes the loudest peak it heard above this (after gain) */
export const PEAK_CEILING_DB = -1;
/** the channel gain's range: a gain needed beyond it means the preamp is far off */
export const GAIN_MIN_DB = -24;
export const GAIN_MAX_DB = 48;
/** needing more gain than this: the preamp is low, and the digital gain brings its noise up too */
export const LOW_PREAMP_GAIN_DB = 30;

const BIN = 0.1, LO = -140, HI = 24;
const NBINS = Math.round((HI - LO) / BIN);

/** Levels in fixed 0.1 dB bins: percentiles over hours without keeping every window. */
export class LevelHistogram {
  private bins = new Uint32Array(NBINS);
  count = 0;
  add(db: number) {
    const i = Math.min(NBINS - 1, Math.max(0, Math.floor((db - LO) / BIN)));
    this.bins[i]++;
    this.count++;
  }
  quantile(q: number): number {
    if (!this.count) return -Infinity;
    const want = q * (this.count - 1);
    let seen = 0;
    for (let i = 0; i < NBINS; i++) {
      seen += this.bins[i];
      if (seen > want) return LO + (i + 0.5) * BIN;
    }
    return HI;
  }
}

const toDb = (x: number) => (x > 0 ? 20 * Math.log10(x) : -Infinity);

export interface LcChannelInfo {
  id: string;
  /** the channel's gain now */
  gainDb: number;
  /** where its loud parts should peak going into its plugins (dBFS after gain, as the meters
   *  show); missing = can't be checked */
  targetDb?: number;
}

export type LcStatus = 'noTarget' | 'waiting' | 'listening' | 'done';

export interface LcChannelState {
  status: LcStatus;
  /** 400 ms windows heard so far */
  windows: number;
  /** highest peak before gain (dBFS) */
  peakDb: number;
  /** check: where its loud parts peaked before gain (dBFS) */
  levelDb?: number;
  /** check: the gain set */
  gainDb?: number;
  /** clipping at the preamp: turn it down there */
  hot?: boolean;
  /** needed over +30 dB: turn the preamp up (the gain is set, but the noise comes up with it) */
  quiet?: boolean;
  /** the target would have taken its loudest peak over -1 dBFS: the gain stopped short of it */
  limited?: boolean;
  /** learn: the target learned so far (dBFS after gain) */
  learnedDb?: number;
  /** windows it needs before it's done (for the progress bar) */
  needed?: number;
}

interface Acc { sq: number; pk: number }
interface Per { hist: LevelHistogram; peak: number; floor: number; done?: { levelDb: number; gainDb: number; hot: boolean; quiet: boolean; limited: boolean } }

export interface LcDone { id: string; gainDb: number; levelDb: number; hot: boolean; quiet: boolean; limited: boolean }

export class LineCheck {
  private acc = new Map<string, Acc>();
  private per = new Map<string, Per>();
  private ms = 0;
  /** check style: 'band' (every channel at once, the band playing) or 'single' (one source at a time) */
  readonly style: 'band' | 'single';
  constructor(readonly mode: 'check' | 'learn', opts: { style?: 'band' | 'single' } = {}) {
    this.style = opts.style ?? 'single';
  }

  private state(id: string): Per {
    let p = this.per.get(id);
    if (!p) this.per.set(id, (p = { hist: new LevelHistogram(), peak: -Infinity, floor: Infinity }));
    return p;
  }

  /** Check a channel again (forget what was heard and its result). */
  reset(id: string) {
    this.per.delete(id);
  }

  /** One meter frame: each channel's source before gain over the last `dtMs` (linear peak and
   *  rms). Returns the channels that finished in this frame (check mode). */
  addFrame(levels: Record<string, { peak: number; rms: number }>, dtMs: number, channels: LcChannelInfo[]): LcDone[] {
    for (const [id, l] of Object.entries(levels)) {
      const a = this.acc.get(id) ?? { sq: 0, pk: 0 };
      a.sq += l.rms * l.rms * dtMs;
      a.pk = Math.max(a.pk, l.peak);
      this.acc.set(id, a);
    }
    this.ms += dtMs;
    if (this.ms < WINDOW_MS) return [];
    const win = new Map<string, { db: number; pk: number }>();
    for (const [id, a] of this.acc) win.set(id, { db: 10 * Math.log10(Math.max(1e-30, a.sq / this.ms)), pk: toDb(a.pk) });
    this.acc.clear();
    this.ms = 0;
    if (this.mode === 'learn') return this.learnWindow(win, channels), [];
    return this.style === 'band' ? this.bandWindow(win, channels) : this.checkWindow(win, channels);
  }

  /** a channel's quiet level, rising slowly (so a source that starts loud gets one once it pauses) */
  private trackFloor(p: Per, db: number) {
    p.floor = Math.min(isFinite(p.floor) ? p.floor + 0.05 : db, db);
  }

  /** set the gain from what was heard: loud parts (quantile q of its peaks) on the target, and
   *  the loudest peak never over the ceiling */
  private finish(c: LcChannelInfo, p: Per, q: number): LcDone {
    const levelDb = p.hist.quantile(q);
    const want = c.targetDb! - levelDb;
    const ceiling = PEAK_CEILING_DB - p.peak;
    const limited = want > ceiling + 0.05;
    const quiet = want > LOW_PREAMP_GAIN_DB;
    const gainDb = Math.round(Math.max(GAIN_MIN_DB, Math.min(GAIN_MAX_DB, want, ceiling)) * 10) / 10;
    const hot = p.peak >= CLIP_DB;
    p.done = { levelDb, gainDb, hot, quiet, limited };
    return { id: c.id, gainDb, levelDb, hot, quiet, limited };
  }

  private bandWindow(win: Map<string, { db: number; pk: number }>, channels: LcChannelInfo[]): LcDone[] {
    const out: LcDone[] = [];
    for (const c of channels) {
      if (c.targetDb === undefined) continue;
      const w = win.get(c.id);
      if (!w || !(w.db > CHECK_SIGNAL_DB)) continue;
      const p = this.state(c.id);
      if (p.done) continue;
      p.hist.add(w.pk);
      p.peak = Math.max(p.peak, w.pk);
      if (p.hist.count >= BAND_WINDOWS) out.push(this.finish(c, p, 0.95));
    }
    return out;
  }

  private checkWindow(win: Map<string, { db: number; pk: number }>, channels: LcChannelInfo[]): LcDone[] {
    // each channel's lead over its own expected level: the one being checked is far ahead
    const scored = channels
      .filter((c) => c.targetDb !== undefined && (win.get(c.id)?.db ?? -Infinity) > CHECK_SIGNAL_DB)
      .map((c) => ({ c, w: win.get(c.id)!, score: win.get(c.id)!.pk - (c.targetDb! - c.gainDb) }))
      .sort((a, b) => b.score - a.score);
    if (!scored.length) return [];
    const [best, second] = scored;
    const p = this.state(best.c.id);
    if (p.done || (second && best.score - second.score < MARGIN_DB)) return [];
    p.hist.add(best.w.pk);
    p.peak = Math.max(p.peak, best.w.pk);
    if (p.hist.count < NEEDED_WINDOWS) return [];
    return [this.finish(best.c, p, 0.9)];
  }

  private learnWindow(win: Map<string, { db: number; pk: number }>, channels: LcChannelInfo[]) {
    for (const c of channels) {
      const w = win.get(c.id);
      if (!w || !isFinite(w.db)) continue;
      const p = this.state(c.id);
      // a slowly rising noise floor: playing = well above it (and above the silence line)
      this.trackFloor(p, w.db);
      if (w.db > MIN_SIGNAL_DB && w.db > p.floor + 20) {
        p.hist.add(w.pk + c.gainDb); // its peaks after gain
        p.peak = Math.max(p.peak, w.pk);
      }
    }
  }

  /** What each channel is up to, for the panel. */
  status(c: LcChannelInfo): LcChannelState {
    const p = this.per.get(c.id);
    const windows = p?.hist.count ?? 0;
    const peakDb = p?.peak ?? -Infinity;
    const needed = this.style === 'band' && this.mode === 'check' ? BAND_WINDOWS : NEEDED_WINDOWS;
    if (this.mode === 'learn') {
      return { status: windows >= NEEDED_WINDOWS ? 'done' : windows ? 'listening' : 'waiting', windows, peakDb, ...(windows >= NEEDED_WINDOWS ? { learnedDb: Math.round(p!.hist.quantile(0.9) * 10) / 10 } : {}) };
    }
    if (c.targetDb === undefined) return { status: 'noTarget', windows, peakDb };
    if (p?.done) return { status: 'done', windows, peakDb, ...p.done };
    return { status: windows ? 'listening' : 'waiting', windows, peakDb, needed };
  }
}
