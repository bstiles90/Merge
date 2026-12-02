import { describe, expect, it } from 'vitest';
import { LineCheck, NEEDED_WINDOWS, type LcChannelInfo } from './lineCheck';

const lin = (db: number) => Math.pow(10, db / 20);
/** feed `seconds` of frames (33 ms) where each channel peaks at the given level (dBFS, before
 *  gain); its rms is `crest` dB lower (speech: ~15-20) */
function feed(lc: LineCheck, seconds: number, levels: Record<string, number>, chans: LcChannelInfo[], crest = 15) {
  const done = [];
  for (let t = 0; t < seconds * 1000; t += 33) {
    const frame: Record<string, { peak: number; rms: number }> = {};
    for (const [id, db] of Object.entries(levels)) frame[id] = { peak: lin(db), rms: lin(db - crest) };
    done.push(...lc.addFrame(frame, 33, chans));
  }
  return done;
}

describe('line check', () => {
  // kick and lead vocal, both built for -20 dBFS going into their plugins, gain 0, no trim
  const chans = (): LcChannelInfo[] => [
    { id: 'ch1', gainDb: 0, targetDb: -20 },
    { id: 'ch2', gainDb: 0, targetDb: -20 },
    { id: 'ch3', gainDb: 0 }, // no target: never checked
  ];

  it('sets each channel\'s gain, checked in turn, so its loud parts land on its target (preamps moved this week)', () => {
    const lc = new LineCheck('check');
    const c = chans();
    // the kick's preamp is 6 dB hotter than when the show was built; the vocal bleeds in at -50
    const kick = feed(lc, 10, { ch1: -14, ch2: -50, ch3: -45 }, c);
    expect(kick.map((d) => d.id)).toEqual(['ch1']);
    expect(kick[0].gainDb).toBeCloseTo(-6, 0);
    expect(kick[0]).toMatchObject({ hot: false, quiet: false });
    // then the vocal, its preamp 9 dB low; the kick is quiet now
    const vox = feed(lc, 10, { ch1: -70, ch2: -29, ch3: -45 }, c);
    expect(vox.map((d) => d.id)).toEqual(['ch2']);
    expect(vox[0].gainDb).toBeCloseTo(9, 0);
    expect(lc.status(c[2]).status).toBe('noTarget');
  });

  it('ignores a channel that is only carrying bleed (no clear winner)', () => {
    const lc = new LineCheck('check');
    // two sources about equally ahead of their targets: neither counts
    expect(feed(lc, 12, { ch1: -20, ch2: -22 }, chans())).toEqual([]);
    expect(lc.status(chans()[0]).windows).toBe(0);
  });

  it('flags a source clipping at the preamp, and one so low the preamp should come up', () => {
    const lc = new LineCheck('check');
    const hot = feed(lc, 10, { ch1: 0.5, ch2: -80 }, chans()); // peaks over -1 dBFS before gain
    expect(hot[0].hot).toBe(true);
    const quiet = feed(lc, 10, { ch1: -110, ch2: -55 }, chans(), 3); // needs +35 dB: the preamp is low
    expect(quiet[0]).toMatchObject({ id: 'ch2', quiet: true });
    expect(quiet[0].gainDb).toBeCloseTo(35, 0);
  });

  it('a channel can be checked again', () => {
    const lc = new LineCheck('check');
    feed(lc, 10, { ch1: -14, ch2: -60 }, chans());
    lc.reset('ch1');
    expect(lc.status(chans()[0]).status).toBe('waiting');
    const again = feed(lc, 10, { ch1: -26, ch2: -60 }, chans());
    expect(again.length).toBe(1);
    expect(again[0].gainDb).toBeCloseTo(6, 0);
  });

  it('learns targets after gain from a performance that was gained right', () => {
    const lc = new LineCheck('learn');
    const c: LcChannelInfo[] = [{ id: 'ch1', gainDb: 6 }, { id: 'ch2', gainDb: -3 }];
    feed(lc, 2, { ch1: -90, ch2: -90 }, c); // silence first: the noise floor
    feed(lc, 12, { ch1: -24, ch2: -12 }, c);
    expect(lc.status(c[0]).learnedDb).toBeCloseTo(-18, 0);
    expect(lc.status(c[1]).learnedDb).toBeCloseTo(-15, 0);
    expect(lc.status(c[0]).windows).toBeGreaterThanOrEqual(NEEDED_WINDOWS);
  });

  it('hits a peak target the way the meters read it (a headset mic: peaks at -29 before gain, target -10 -> +19)', () => {
    const lc = new LineCheck('check');
    const c: LcChannelInfo[] = [{ id: 'ch1', gainDb: 0, targetDb: -10 }];
    // speech: peaks -29 dBFS, average ~18 dB lower (what used to be matched, giving ~+37)
    const d = feed(lc, 10, { ch1: -29 }, c, 18);
    expect(d[0].gainDb).toBeCloseTo(19, 0);
    expect(d[0].limited).toBe(false);
  });

  it('never sets a gain that takes the loudest peak heard over -1 dBFS', () => {
    const lc = new LineCheck('check');
    const c: LcChannelInfo[] = [{ id: 'ch1', gainDb: 0, targetDb: -3 }];
    // loud parts peak at -30, with one shout at -6: the target would want +27, the shout allows +5
    feed(lc, 0.4, { ch1: -6 }, c); // one 400 ms window with the shout
    const d = feed(lc, 10, { ch1: -30 }, c);
    expect(d[0].limited).toBe(true);
    expect(d[0].gainDb).toBeCloseTo(5, 0);
  });
});
