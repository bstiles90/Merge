import { describe, expect, it } from 'vitest';
import { SpaceMover, solveSpace, spaceMeasures, spaceTarget, type SpaceBlock, type SpaceFeed } from './space';
import type { SoundProfile } from './balance';

/** a phrase every 2 s (1.2 s on): dry centred signal, and a wide decaying tail on the FX return */
function blocks(n = 200, wetDb = 0): SpaceBlock[] {
  const a = Math.pow(10, wetDb / 10);
  const out: SpaceBlock[] = [];
  let env = 0;
  for (let i = 0; i < n; i++) {
    const on = i % 20 < 12;
    env = on ? 1 : env * Math.exp(-0.1 / 0.6);
    out.push({ dm: on ? 0.01 : 0, ds: 0, wm: 0.0004 * env * env * a, ws: 0.0004 * env * env * a });
  }
  return out;
}

describe('Intelligence space: measuring', () => {
  it('matches the Lab exactly (mi/analysis.py space_measures on the same blocks)', () => {
    const b: SpaceBlock[] = [];
    for (let i = 0; i < 200; i++) {
      const silent = i % 13 === 0;
      b.push({ dm: silent ? 0 : Math.pow(1 + Math.sin(i * 0.37), 2) * 0.01 + 1e-5, ds: silent ? 0 : 0.002 * (1 + Math.cos(i * 0.11)), wm: 0, ws: 0 });
    }
    const m = spaceMeasures(b);
    expect(m.width).toBeCloseTo(-8.8605, 3);
    expect(m.gapFill).toBeCloseTo(-21.8277, 3);
  });

  it('a wetter group is wider and fills its gaps', () => {
    const dry = spaceMeasures(blocks(200, -40)), wet = spaceMeasures(blocks(200, 6));
    expect(wet.width).toBeGreaterThan(dry.width + 10);
    expect(wet.gapFill).toBeGreaterThan(dry.gapFill + 10);
  });
});

describe('Intelligence space: moves on the FX returns', () => {
  const tol = { width: 1, gapFill: 1 };
  it('too dry: the FX come up; too wet: they go down; close enough: left alone', () => {
    const aim = spaceMeasures(blocks(200, 0));
    expect(solveSpace(blocks(200, -6), aim, tol, 12)).toBeGreaterThan(3);
    expect(solveSpace(blocks(200, 6), aim, tol, 12)).toBeLessThan(-3);
    expect(solveSpace(blocks(200, 0.3), aim, tol, 12)).toBe(0);
  });

  it('stays inside the range it is given', () => {
    const aim = spaceMeasures(blocks(200, 0));
    expect(solveSpace(blocks(200, -20), aim, tol, 4)).toBe(4);
  });

  it('closed loop: riding the FX of a too-dry group brings width and tail toward the profile', () => {
    const t = spaceMeasures(blocks(200, 0));
    const profile = {
      name: 'x', groups: ['vocals'], balance: {}, settings: { baselineBlend_beta: 1 },
      space: { vocals: { width_dB: { median: t.width, p25: t.width - 1, p75: t.width + 1 }, gapFill_dB: { median: t.gapFill, p25: t.gapFill - 1, p75: t.gapFill + 1 }, nRefs: 3 } },
    } as SoundProfile;
    expect(spaceTarget(profile, 'vocals')).toBeTruthy();
    const sm = new SpaceMover(profile);
    const feeds: SpaceFeed[] = [{ g: 'vocals', dry: [{ bus: 0, gain: 1 }], wet: [{ bus: 1, gain: 1, id: 'bus2' }] }];
    let fx = -8; // the engineer's verb is 8 dB too low
    for (let sec = 0; sec < 60; sec++) {
      const src = blocks(200, fx);
      for (let k = 0; k < 10; k++) {
        const b = src[(sec * 10 + k) % 200];
        sm.addFrame([[b.dm, b.ds], [b.wm, b.ws]], feeds, () => true, 100);
      }
      const v = sm.evaluate(feeds, 12)[0];
      if (v.move) {
        const step = Math.max(-3, Math.min(3, 0.5 * v.move));
        fx += step;
        sm.applied('vocals', step);
      }
    }
    expect(fx).toBeGreaterThan(-3);
    expect(fx).toBeLessThan(3);
  });
});
