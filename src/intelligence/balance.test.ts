import { describe, expect, it } from 'vitest';
import { BalanceMover, groupOf, groupFromName, rideStep, solveMoves, type ChannelFeed, type SoundProfile } from './balance';

const busNames: Record<string, string> = { bus1: 'Drums', bus2: 'Electrics', bus3: 'Keys', bus4: 'Vocals', bus5: 'FX' };

describe('Intelligence balance: groups', () => {
  it('maps channels by the group bus they feed, and by name when there is no bus (bass)', () => {
    const g = (name: string, routes: string[] = [], intelGroup?: string) => groupOf({ id: 'x', name, routes, intelGroup }, (id) => busNames[id]);
    expect(g('Kick In', ['bus1'])).toBe('drums');
    expect(g('EG 1', ['bus2'])).toBe('guitars'); // Electrics
    expect(g('Piano', ['bus3'])).toBe('keys');
    expect(g('BGV 2', ['bus4'])).toBe('vocals');
    expect(g('Bass DI')).toBe('bass'); // no Bass bus
    expect(g('Verb Return', ['bus5'])).toBeUndefined(); // FX is no group
    expect(g('HS1 Pastor')).toBeUndefined(); // speech
    expect(g('Synth Pad', ['bus3'])).toBe('keys'); // the bus wins (its Keys)
    expect(g('Bass DI', [], 'none')).toBeUndefined(); // left out by the engineer
    expect(g('Loop', [], 'synths')).toBe('synths'); // chosen by the engineer
    expect(groupFromName('Room L')).toBe('drums');
    expect(groupFromName('Click Track')).toBeUndefined(); // not music, not Synths
    expect(groupFromName('Guide')).toBeUndefined();
  });
});

const profile: SoundProfile = {
  name: 'Test profile',
  groups: ['vocals', 'drums', 'bass'],
  settings: { baselineBlend_beta: 1 }, // aim straight at the profile for these tests
  balance: {
    'vocals|drums': { byDensity: { all: { median: 4, p25: 3, p75: 5 }, medium: { median: 4, p25: 3, p75: 5 }, full: { median: 4, p25: 3, p75: 5 } }, confidence: 1 },
    'drums|bass': { byDensity: { all: { median: 2, p25: 1, p75: 3 }, full: { median: 2, p25: 1, p75: 3 } }, confidence: 1 },
  },
};

describe('Intelligence balance: moves', () => {
  it('moves the vocals up when they sit too low against the drums', () => {
    const moves = solveMoves(['vocals', 'drums'], [{ a: 'vocals', b: 'drums', now: 0, target: 4, aim: 4, p25: 3, p75: 5 }], profile);
    expect(moves.vocals!).toBeGreaterThan(1);
    expect(moves.drums!).toBeLessThan(-1);
    expect(moves.vocals! - moves.drums!).toBeGreaterThan(2.5); // most of the 4 LU gap, the rest held back by the pull toward no move
  });

  it('leaves a pair alone when it already sits inside the profile', () => {
    expect(solveMoves(['vocals', 'drums'], [{ a: 'vocals', b: 'drums', now: 3.8, target: 4, aim: 4, p25: 3, p75: 5 }], profile)).toEqual({});
  });

  it('riding: at most 1 dB a second, never past 4 dB', () => {
    let o = {};
    for (let i = 0; i < 10; i++) o = rideStep(o, { vocals: 6 });
    expect(rideStep({}, { vocals: 6 }).vocals).toBe(1);
    expect((o as { vocals: number }).vocals).toBe(4);
  });

  it('closed loop: playing the groups, Ride brings vocals against drums toward the profile and stops there', () => {
    const mover = new BalanceMover(profile);
    const lin = (lu: number) => Math.pow(10, (lu + 0.691) / 10); // K-weighted power for a loudness
    let offsets: Record<string, number> = {};
    const db = (x: number) => Math.pow(10, x / 20);
    // vocals and drums both at -20 LUFS (0 LU apart; the profile wants vocals 4 above)
    for (let s = 0; s < 40; s++) {
      for (let b = 0; b < 30; b++) {
        const feeds: ChannelFeed[] = [
          { id: 'ch1', group: 'vocals', post: db(offsets.vocals ?? 0) },
          { id: 'ch2', group: 'drums', post: db(offsets.drums ?? 0) },
        ];
        mover.addFrame({ ch1: lin(-20), ch2: lin(-20) }, feeds, 33.4, -17);
      }
      const v = mover.evaluate({ vocals: 1, drums: 1 });
      if (s > 4) offsets = rideStep(offsets, v.proposal) as Record<string, number>;
    }
    const v = mover.evaluate({ vocals: 1, drums: 1 });
    expect(v.groups.every((g) => g.active)).toBe(true);
    const gap = v.pairs[0].now;
    expect(gap).toBeGreaterThan(2.8);
    expect(gap).toBeLessThan(5.2);
    expect(Math.abs(offsets.vocals ?? 0)).toBeLessThanOrEqual(4);
  });
});
