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
  if (perf.stuckMs)
    return {
      text: perf.stuckIn ? `AUDIO STUCK · ${perf.stuckIn}` : 'AUDIO STUCK',
      level: 'bad',
      title: `The audio has been stuck for ${Math.round(perf.stuckMs / 1000)} s${perf.stuckIn ? ` inside ${perf.stuckIn}` : ''}: nothing plays and the playhead can't move. Quit Merge; when it opens again it offers to switch that plugin off.`,
    };
  if (perf.pdc !== undefined && perf.pdcCap && perf.pdc > perf.pdcCap)
    return { text: 'PDC OVER LIMIT', level: 'bad', title: 'The plugins need more delay compensation than Merge can line up: paths through the slowest plugins are out of time. See the Performance panel for which plugins.' };
  if (perf.noBlocks)
    return { text: 'NO AUDIO FROM DEVICE', level: 'bad', title: 'The audio interface is open but asked Merge for no audio in the last second: nothing plays and the playhead cannot move. Try another device or buffer size in Audio settings.' };
  const text = `DSP ${Math.round(perf.load * 100)}%${perf.threads && perf.threads > 1 ? ` · ${perf.threads} cores` : ''}`;
  const reason = perfBadReason(perf);
  if (reason) return { text, level: 'bad', title: `${reason} in the last second` };
  if (lastBadMs !== undefined && nowMs >= lastBadMs && nowMs - lastBadMs < perfHoldMs) {
    return { text, level: 'bad', title: lastBadReason ? `${lastBadReason} (recent report)` : 'Audio issue in the last 3 seconds' };
  }
  return { text, level: perf.peak >= 0.7 ? 'warn' : 'ok' };
}
