// How late audio comes out of Merge compared with when it went in: what a video switcher needs
// to line sound up with picture. The interface's own round trip (its input and output latency
// plus one buffer), plus plugin delay compensation (every path waits for the slowest plugin chain
// into Main LR), plus any lip-sync delay set on Main LR.

export interface Throughput {
  totalMs: number;
  deviceMs: number;
  pluginsMs: number;
  mainDelayMs: number;
}

export function throughLatency(deviceRoundTripMs: number | undefined, pdcSamples: number, sampleRate: number, mainDelayMs: number): Throughput | undefined {
  if (deviceRoundTripMs === undefined || !sampleRate) return undefined;
  const pluginsMs = (1000 * Math.max(0, pdcSamples)) / sampleRate;
  const mainDelay = Math.max(0, mainDelayMs || 0);
  return { totalMs: deviceRoundTripMs + pluginsMs + mainDelay, deviceMs: deviceRoundTripMs, pluginsMs, mainDelayMs: mainDelay };
}

/** The same in video frames (switchers set audio delay in frames). */
export const framesAt = (ms: number, fps: number) => (ms * fps) / 1000;

export function describeThroughput(t: Throughput): string {
  const parts = [`interface ${t.deviceMs.toFixed(1)} ms`, `plugins ${t.pluginsMs.toFixed(1)} ms`];
  if (t.mainDelayMs > 0) parts.push(`Main LR delay ${t.mainDelayMs.toFixed(1)} ms`);
  return `${t.totalMs.toFixed(1)} ms ≈ ${framesAt(t.totalMs, 29.97).toFixed(1)} frames at 29.97 · ${framesAt(t.totalMs, 59.94).toFixed(1)} at 59.94 (${parts.join(' + ')})`;
}
