import { describe, expect, it } from 'vitest';
import { LineCheck, MAX_TRIM_DB, NEEDED_WINDOWS, type LcChannelInfo } from './lineCheck';

const lin = (db: number) => Math.pow(10, db / 20);
/** feed `seconds` of frames (33 ms) where each channel plays at the given rms (dBFS, before gain) */
function feed(lc: LineCheck, seconds: number, levels: Record<string, number>, chans: LcChannelInfo[], peakOver = 10) {
  const done = [];
  for (let t = 0; t < seconds * 1000; t += 33) {
    const frame: Record<string, { peak: number; rms: number }> = {};
    for (const [id, db] of Object.entries(levels)) frame[id] = { rms: lin(db), peak: lin(db + peakOver) };
    done.push(...lc.addFrame(frame, 33, chans));
  }
  return done;
}

describe('line check', () => {
  // kick and lead vocal, both built for -20 dBFS going into their plugins, gain 0, no trim
  const chans = (): LcChannelInfo[] => [
    { id: 'ch1', gainDb: 0, trimDb: 0, targetDb: -20 },
    { id: 'ch2', gainDb: 0, trimDb: 0, targetDb: -20 },
    { id: 'ch3', gainDb: 0, trimDb: 0 }, // no target: never checked
  ];

  it('sets each channel checked in turn so its loud parts land on its target (preamps moved this week)', () => {
    const lc = new LineCheck('check');
    const c = chans();
    // the kick's preamp is 6 dB hotter than when the show was built; the vocal bleeds in at -50
    const kick = feed(lc, 10, { ch1: -14, ch2: -50, ch3: -45 }, c);
    expect(kick.map((d) => d.id)).toEqual(['ch1']);
    expect(kick[0].trimDb).toBeCloseTo(-6, 0);
    expect(kick[0]).toMatchObject({ hot: false, quiet: false });
    // then the vocal, its preamp 9 dB low; the kick is quiet now
    const vox = feed(lc, 10, { ch1: -70, ch2: -29, ch3: -45 }, c);
    expect(vox.map((d) => d.id)).toEqual(['ch2']);
    expect(vox[0].trimDb).toBeCloseTo(9, 0);
    expect(lc.status(c[2]).status).toBe('noTarget');
  });

  it('ignores a channel that is only carrying bleed (no clear winner)', () => {
    const lc = new LineCheck('check');
    // two sources about equally ahead of their targets: neither counts
    expect(feed(lc, 12, { ch1: -20, ch2: -22 }, chans())).toEqual([]);
    expect(lc.status(chans()[0]).windows).toBe(0);
  });

  it('flags a source clipping at the preamp, and one so low the trim is capped', () => {
    const lc = new LineCheck('check');
    const hot = feed(lc, 10, { ch1: -5, ch2: -80 }, chans(), 6); // peaks at +1 dBFS before gain
    expect(hot[0].hot).toBe(true);
    const quiet = feed(lc, 10, { ch1: -90, ch2: -55 }, chans()); // would need +35 dB
    expect(quiet[0]).toMatchObject({ id: 'ch2', quiet: true, trimDb: MAX_TRIM_DB });
  });

  it('a channel can be checked again', () => {
    const lc = new LineCheck('check');
    feed(lc, 10, { ch1: -14, ch2: -60 }, chans());
    lc.reset('ch1');
    expect(lc.status(chans()[0]).status).toBe('waiting');
    const again = feed(lc, 10, { ch1: -26, ch2: -60 }, chans());
    expect(again.length).toBe(1);
    expect(again[0].trimDb).toBeCloseTo(6, 0);
  });

  it('learns targets after gain from a performance that was gained right', () => {
    const lc = new LineCheck('learn');
    const c: LcChannelInfo[] = [{ id: 'ch1', gainDb: 6, trimDb: 0 }, { id: 'ch2', gainDb: -3, trimDb: 0 }];
    feed(lc, 2, { ch1: -90, ch2: -90 }, c); // silence first: the noise floor
    feed(lc, 12, { ch1: -24, ch2: -12 }, c);
    expect(lc.status(c[0]).learnedDb).toBeCloseTo(-18, 0);
    expect(lc.status(c[1]).learnedDb).toBeCloseTo(-15, 0);
    expect(lc.status(c[0]).windows).toBeGreaterThanOrEqual(NEEDED_WINDOWS);
  });
});
