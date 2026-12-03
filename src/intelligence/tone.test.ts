import { describe, expect, it } from 'vitest';
import type { SoundProfile } from './balance';
import { solveTone, tonalShape, ToneMover, toneRideStep, toneTarget, TONE_LIMIT_DB, type ToneChannelFeed } from './tone';

// band powers (linear) for three drum mics: kick (lows), snare (body + crack), overheads (air)
const KICK = [1.0, 0.8, 0.2, 0.05, 0.02, 0.02, 0.01, 0.005, 0.002];
const SNARE = [0.01, 0.05, 0.6, 0.5, 0.4, 0.5, 0.4, 0.1, 0.02];
const OH = [0.01, 0.02, 0.05, 0.08, 0.1, 0.2, 0.4, 0.6, 0.5];
const db = (x: number) => Math.pow(10, x / 10);
const mix = (gk: number, gs: number, go: number) => KICK.map((_, b) => KICK[b] * db(gk) + SNARE[b] * db(gs) + OH[b] * db(go));
const shapeOf = (e: number[]) => tonalShape(e.map((p) => 10 * Math.log10(p)));
const level = (e: number[]) => 10 * Math.log10(e.reduce((a, b) => a + b, 0));

describe('Intelligence tone: measuring', () => {
  it('takes the level out the way the Lab does (a flat spectrum is flat, any level)', () => {
    expect(tonalShape(new Array(9).fill(-20)).every((v) => Math.abs(v) < 1e-9)).toBe(true);
    const a = tonalShape([-10, -12, -15, -20, -22, -25, -30, -35, -40]);
    const b = tonalShape([0, -2, -5, -10, -12, -15, -20, -25, -30]);
    a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));
  });

  it("reads a group's tone from the profile", () => {
    const p = { name: 'x', groups: ['drums'], balance: {}, tonal: { drums: { shape_dB: { median: shapeOf(mix(0, 0, 0)), iqr: new Array(9).fill(2) }, nRefs: 4 } } } as SoundProfile;
    expect(toneTarget(p, 'drums')?.median.length).toBe(9);
    expect(toneTarget(p, 'vocals')).toBeUndefined();
  });
});

describe('Intelligence tone: moves inside a group', () => {
  const aim = shapeOf(mix(0, 0, 0));
  const iqr = new Array(9).fill(1);

  it('snare too low and overheads too loud: snare up, overheads down, kick about where it is', () => {
    const x = solveTone([{ ids: ['k'], bands: KICK }, { ids: ['s'], bands: SNARE.map((v) => v * db(-5)) }, { ids: ['o'], bands: OH.map((v) => v * db(5)) }], aim, iqr);
    expect(x[1]).toBeGreaterThan(1); // snare up
    expect(x[2]).toBeLessThan(-1); // overheads down
    expect(Math.abs(x[0])).toBeLessThan(Math.abs(x[1]));
    expect(Math.max(...x.map(Math.abs))).toBeLessThanOrEqual(TONE_LIMIT_DB);
  });

  it('keeps the group level where it is (the balance mover owns that)', () => {
    const units = [{ ids: ['k'], bands: KICK }, { ids: ['s'], bands: SNARE.map((v) => v * db(-5)) }, { ids: ['o'], bands: OH.map((v) => v * db(5)) }];
    const x = solveTone(units, aim, iqr);
    const before = mix(0, -5, 5), after = mix(x[0], -5 + x[1], 5 + x[2]);
    expect(Math.abs(level(after) - level(before))).toBeLessThan(1.5);
  });

  it('leaves a group alone when its tone already sits inside the profile', () => {
    expect(solveTone([{ ids: ['k'], bands: KICK }, { ids: ['s'], bands: SNARE.map((v) => v * db(0.5)) }, { ids: ['o'], bands: OH }], aim, new Array(9).fill(3))).toEqual([0, 0, 0]);
  });

  it("doesn't move a channel the engineer is holding", () => {
    const x = solveTone([{ ids: ['k'], bands: KICK }, { ids: ['s'], bands: SNARE.map((v) => v * db(-5)), held: true }, { ids: ['o'], bands: OH.map((v) => v * db(5)) }], aim, iqr);
    expect(x[1]).toBe(0);
    expect(x[2]).toBeLessThan(-0.5);
  });

  it('riding: at most 0.5 dB a second, never past 3 dB', () => {
    let o: Record<string, number> = {};
    for (let i = 0; i < 20; i++) o = toneRideStep(o, { s: 5 });
    expect(toneRideStep({}, { s: 5 }).s).toBe(0.5);
    expect(o.s).toBe(3);
  });

  it('closed loop: Ride pulls a snare-low, overheads-high drum group back toward the profile', () => {
    const profile = { name: 'x', groups: ['drums'], balance: {}, settings: { baselineBlend_beta: 1 }, tonal: { drums: { shape_dB: { median: aim, iqr }, nRefs: 4 } } } as SoundProfile;
    const tm = new ToneMover(profile);
    const fader: Record<string, number> = { ch1: 0, ch2: -4, ch3: 4 };
    let off: Record<string, number> = {};
    const err = () => {
      const s = shapeOf(mix(fader.ch1 + (off.ch1 ?? 0), fader.ch2 + (off.ch2 ?? 0), fader.ch3 + (off.ch3 ?? 0)));
      return Math.max(...s.map((v, i) => Math.abs(v - aim[i])));
    };
    const start = err();
    for (let sec = 0; sec < 40; sec++) {
      const feeds: ToneChannelFeed[] = ['ch1', 'ch2', 'ch3'].map((id) => ({ id, group: 'drums', post: Math.pow(10, (fader[id] + (off[id] ?? 0)) / 20) }));
      for (let f = 0; f < 7; f++) tm.addFrame([KICK, SNARE, OH], feeds, () => true, 1 / 7);
      const v = tm.evaluate(feeds).find((g) => g.g === 'drums')!;
      off = toneRideStep(off, v.moves);
    }
    expect(off.ch2).toBeGreaterThan(1.5);
    expect(off.ch3).toBeLessThan(-1.5);
    expect(err()).toBeLessThan(start * 0.6);
  });
});
