import { describe, expect, it } from 'vitest';
import { fmtDuration, soakReportHtml, type SoakReport } from './soakReport';

export function sampleReport(pass = false): SoakReport {
  const n = 600;
  const series = Array.from({ length: n }, (_, i) => {
    const t = i * 24; // a 4 h run in 600 buckets
    const avg = 0.62 + 0.08 * Math.sin(i / 40);
    const bad = !pass && (i === 210 || i === 455);
    return [t, +avg.toFixed(3), +(avg + 0.18 + (bad ? 0.5 : 0)).toFixed(3), 812 + i * 0.05, +(0.41 + 0.05 * Math.sin(i / 25)).toFixed(3), bad ? 2 : 0, bad && i === 455 ? 1 : 0, 0, 0, true];
  });
  const hist = Array.from({ length: 101 }, (_, i) => Math.round(1e6 * Math.exp(-((i - 31) ** 2) / 40)) + (!pass && i === 55 ? 3 : 0));
  return {
    name: 'SoundGrid full template',
    started: Date.UTC(2026, 10, 30, 18, 0),
    folder: '/Users/test/Library/Application Support/Merge/Soak/2026-11-30 18-00-00',
    system: 'Merge 0.9\nAudio device: CoreAudio / SoundGrid\nSample rate: 48000 Hz, buffer 128 samples',
    duration: 14400,
    samples: 14400,
    playingSeconds: 14000,
    recordingSeconds: 3600,
    dsp: { avg: 0.62, peak: pass ? 0.88 : 1.32, p50: 0.62, p95: 0.74, p99: 0.8, p999: 0.86, blocks: 5_400_000, hist, histWidth: 0.02 },
    late: pass ? 0 : 4,
    xruns: pass ? 0 : 1,
    disk: 0,
    noAudioSeconds: 0,
    stuckEpisodes: 0,
    stuckMaxMs: 0,
    memory: { start: 812, end: 842, max: 845, growthPerHour: 7.4 },
    criticalPath: { avg: 0.41, max: 0.47 },
    warnings: pass ? 0 : 2,
    errors: pass ? 0 : 1,
    gaps: 0,
    checks: [
      { name: 'Audio dropouts', pass: pass, value: pass ? '0 device xruns' : '1 device xruns, 0 s without audio, 0 stuck', rule: 'none' },
      { name: 'Deadline misses', pass: pass, value: `${pass ? 0 : 4} late blocks`, rule: 'no audio block over its time budget' },
      { name: 'DSP load (99th percentile)', pass: true, value: '80%', rule: 'under 85% of the buffer time' },
      { name: 'Memory growth', pass: true, value: '7.4 MB per hour', rule: 'under 25 MB per hour after the first 10 minutes' },
      { name: 'Recording errors', pass: null, value: 'needs 30 min or more', rule: 'none' },
    ],
    pass,
    events: [
      { time: '2026-11-30T18:00:00Z', t: 0, level: 'info', kind: 'start', text: 'Soak test started' },
      ...(pass
        ? []
        : [
            { time: '2026-11-30T19:24:00Z', t: 5040, level: 'warning', kind: 'late', text: '2 audio block(s) over their time budget (peak load 132%)' },
            { time: '2026-11-30T21:02:00Z', t: 10920, level: 'error', kind: 'xrun', text: '1 dropout(s) reported by the audio device <SoundGrid>' },
            { time: '2026-11-30T21:02:00Z', t: 10920, level: 'warning', kind: 'late', text: '2 audio block(s) over their time budget' },
          ]),
    ],
    series,
  };
}

describe('soak report', () => {
  it('shows the verdict, failed checks and escapes event text', () => {
    const html = soakReportHtml(sampleReport(false), '1.2.3');
    expect(html).toContain('✕ FAIL');
    expect(html).toContain('Failed: Audio dropouts, Deadline misses.');
    expect(html).toContain('&lt;SoundGrid&gt;');
    expect(html).not.toContain('<SoundGrid>');
    expect(html).toContain('Not enough data');
  });

  it('passes when every check does', () => {
    const html = soakReportHtml(sampleReport(true));
    expect(html).toContain('✓ PASS');
    expect(html).toContain('Every check passed.');
  });

  it('formats durations', () => {
    expect(fmtDuration(14400)).toBe('4 h 00 min');
    expect(fmtDuration(95)).toBe('1 min 35 s');
  });
});
