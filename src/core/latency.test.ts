import { describe, expect, it } from 'vitest';
import { describeThroughput, framesAt, throughLatency } from './latency';

describe('latency through Merge (for lining up with video)', () => {
  it('adds the interface round trip, plugin delay compensation and the Main LR delay', () => {
    const t = throughLatency(53.3, 960, 48000, 0)!;
    expect(t.pluginsMs).toBeCloseTo(20, 6);
    expect(t.totalMs).toBeCloseTo(73.3, 6);
    expect(throughLatency(53.3, 960, 48000, 40)!.totalMs).toBeCloseTo(113.3, 6);
  });
  it('gives it in video frames', () => {
    expect(framesAt(100, 30)).toBeCloseTo(3, 6);
    expect(describeThroughput(throughLatency(50, 0, 48000, 0)!)).toContain('1.5 frames at 29.97');
  });
  it('is unknown without the interface', () => {
    expect(throughLatency(undefined, 0, 48000, 0)).toBeUndefined();
  });
});
