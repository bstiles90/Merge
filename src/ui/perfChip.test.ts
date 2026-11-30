import { describe, expect, it } from 'vitest';
import { chipState } from './perfChip';

const normal = { load: 0.45, peak: 0.6, late: 0, disk: 0, xruns: 0, playing: true };

describe('DSP chip', () => {
  it('hides without native performance telemetry, even during a recent warning', () => {
    expect(chipState(undefined, 4000, 3999)).toBeUndefined();
  });

  it('says the engine is not responding when its reports stop', () => {
    expect(chipState({ ...normal, at: 1000 }, 4000)?.text).toBe('DSP 45%');
    const stuck = chipState({ ...normal, load: 0, at: 1000 }, 5000);
    expect(stuck?.text).toBe('ENGINE NOT RESPONDING');
    expect(stuck?.level).toBe('bad');
  });

  it('says the audio is stuck, and in which plugin', () => {
    const stuck = chipState({ ...normal, load: 0, stuckMs: 4200, stuckIn: 'Weiss Deess' }, 5000);
    expect(stuck?.text).toBe('AUDIO STUCK · Weiss Deess');
    expect(stuck?.level).toBe('bad');
  });

  it('warns when the plugins need more delay compensation than the engine covers', () => {
    expect(chipState({ ...normal, pdc: 60000, pdcCap: 48000 }, 5000)?.text).toBe('PDC OVER LIMIT');
    expect(chipState({ ...normal, pdc: 3000, pdcCap: 48000 }, 5000)?.text).toBe('DSP 45%');
  });

  it('shows rounded average load and labels multiple cores', () => {
    expect(chipState({ ...normal, load: 0.451, threads: 3 }, 5000)?.text).toBe('DSP 45% · 3 cores');
    expect(chipState({ ...normal, threads: 1 }, 5000)?.text).toBe('DSP 45%');
    expect(chipState(normal, 5000)?.text).toBe('DSP 45%');
    expect(chipState({ ...normal, load: 1.249, peak: 1.27 }, 5000)?.text).toBe('DSP 125%');
  });

  it.each([
    { peak: 0.699, level: 'ok' },
    { peak: 0.7, level: 'warn' },
    { peak: 1, level: 'warn' },
    { peak: 1.001, level: 'bad' },
  ])('uses peak load $peak to set the $level level', ({ peak, level }) => {
    const state = chipState({ ...normal, peak }, 5000);
    expect(state?.level).toBe(level);
    if (level === 'bad') expect(state?.title).toBeTruthy();
    else expect(state?.title).toBeUndefined();
  });

  it('shows a tooltip for actual dropouts in the requested order', () => {
    const state = chipState({ ...normal, late: 12, xruns: 4 }, 5000);
    expect(state?.level).toBe('bad');
    expect(state?.title).toBe('12 late blocks · 4 device dropouts in the last second');

    const allCounters = chipState({ ...normal, late: 12, disk: 2, xruns: 4 }, 5000);
    expect(allCounters?.title).toMatch(/12 late blocks · 2 disk.* · 4 device dropouts in the last second/);
    expect(chipState({ ...normal, late: 1 }, 5000)?.level).toBe('bad');
    expect(chipState({ ...normal, disk: 1 }, 5000)?.level).toBe('bad');
    expect(chipState({ ...normal, xruns: 1 }, 5000)?.level).toBe('bad');
  });

  it('holds a red warning for three seconds and preserves the previous reason', () => {
    const reason = '12 late blocks · 4 device dropouts';
    const held = chipState(normal, 2999, 0, reason);
    expect(held).toMatchObject({ level: 'bad', text: 'DSP 45%' });
    expect(held?.title).toContain(reason);
    expect(held?.title).toContain('recent report');

    const current = chipState({ ...normal, xruns: 4 }, 2999, 0, reason);
    expect(current?.title).toBe('4 device dropouts in the last second');
    expect(chipState({ ...normal, peak: 0.85 }, 3000, 0, reason)).toMatchObject({ level: 'warn' });
    expect(chipState(normal, 3000, 0, reason)?.title).toBeUndefined();
  });

  it('shows a general tooltip when holding without a previous reason', () => {
    const state = chipState(normal, 5000, 4000);
    expect(state?.level).toBe('bad');
    expect(state?.title).toBe('Audio issue in the last 3 seconds');
  });
});
