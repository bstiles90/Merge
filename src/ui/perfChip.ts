import type { NativePerf } from '../native/bridge';

export const perfHoldMs = 3000;
/** The engine reports once a second: this long without a report means it is stuck. */
export const perfStaleMs = 3500;

export interface PerfChipState {
  text: string;
  level: 'ok' | 'warn' | 'bad';
  title?: string;
}

export function perfBadReason(perf: NativePerf): string | undefined {
  const problems = [];
  if (perf.late > 0) problems.push(`${perf.late} late block${perf.late === 1 ? '' : 's'}`);
  if (perf.disk > 0) problems.push(`${perf.disk} disk miss${perf.disk === 1 ? '' : 'es'}`);
  if (perf.xruns > 0) problems.push(`${perf.xruns} device dropout${perf.xruns === 1 ? '' : 's'}`);
  if (problems.length) return problems.join(' · ');
  if (perf.peak > 1) return 'DSP peak exceeded 100%';
}

export function chipState(
  perf: NativePerf | undefined,
  nowMs: number,
  lastBadMs?: number,
  lastBadReason?: string,
): PerfChipState | undefined {
  if (!perf) return;
  if (perf.at !== undefined && nowMs - perf.at > perfStaleMs)
    return {
      text: 'ENGINE NOT RESPONDING',
      level: 'bad',
      title: `No report from the audio engine for ${Math.round((nowMs - perf.at) / 1000)} s: it is stuck (a plugin, most likely). merge.log names what it is inside.`,
    };
  const text = `DSP ${Math.round(perf.load * 100)}%${perf.threads && perf.threads > 1 ? ` · ${perf.threads} cores` : ''}`;
  const reason = perfBadReason(perf);
  if (reason) return { text, level: 'bad', title: `${reason} in the last second` };
  if (lastBadMs !== undefined && nowMs >= lastBadMs && nowMs - lastBadMs < perfHoldMs) {
    return { text, level: 'bad', title: lastBadReason ? `${lastBadReason} (recent report)` : 'Audio issue in the last 3 seconds' };
  }
  return { text, level: perf.peak >= 0.7 ? 'warn' : 'ok' };
}
