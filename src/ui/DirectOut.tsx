// Direct outs: an interface output fed straight from one channel (a talkback mic sent to a
// channel on the main console, a feed to a recorder...). Patched in the output patch; the tap
// point belongs to the channel.

import { useConsole } from '../core/store';
import type { Channel, ConsoleState, DirectTap, OutputSource } from '../core/types';
import { useNative } from '../native/bridge';
import { useEngine } from './useEngine';

export const DIRECT_TAPS: { id: DirectTap; label: string; about: string }[] = [
  { id: 'input', label: 'Pre-plugins', about: 'After input gain, before the plugins and the fader' },
  { id: 'pre', label: 'Pre-fader', about: 'After the plugins, before the fader (the fader and mute don’t affect it)' },
  { id: 'post', label: 'Post-fader', about: 'After the plugins and the fader (follows mute and DCAs)' },
];

/** The interface's outputs: names (when the engine knows them) and how many are connected. */
export function useOutputs(): { names?: string[]; max: number; rows: number } {
  const s = useConsole();
  const engine = useEngine();
  const native = useNative();
  const names = native.status === 'connected' ? native.device?.outputs : undefined;
  const max = names ? names.length : engine?.maxOutputChannels ?? 2;
  return { names, max, rows: Math.max(2, Math.min(64, Math.max(max, s.io.outputPatch.length))) };
}

/** Outputs patched from this channel's direct out, by side. */
export function directOutputs(s: Pick<ConsoleState, 'io'>, chId: string): { out: number; side: 0 | 1 }[] {
  return s.io.outputPatch.flatMap((o, i) => (o?.src === chId ? [{ out: i, side: o.side }] : []));
}

/** Patch output `i` (null clears it). */
export function setOutput(s: ReturnType<typeof useConsole.getState>, i: number, o: OutputSource | null) {
  s.update((st) => {
    const patch = st.io.outputPatch.slice();
    while (patch.length <= i) patch.push(null);
    patch[i] = o;
    return { io: { ...st.io, outputPatch: patch } };
  });
}

export function DirectTapSelect({ ch }: { ch: Channel }) {
  const s = useConsole();
  const tap = ch.directTap ?? 'pre';
  return (
    <select className="direct-tap" value={tap} title={DIRECT_TAPS.find((t) => t.id === tap)?.about} onChange={(e) => s.updateChannel(ch.id, { directTap: e.target.value as DirectTap })}>
      {DIRECT_TAPS.map((t) => <option key={t.id} value={t.id} title={t.about}>{t.label}</option>)}
    </select>
  );
}

/** Inspector block: which output(s) the channel's direct out feeds, and where it's taken. */
export function DirectOutBlock({ ch }: { ch: Channel }) {
  const s = useConsole();
  const { names, max, rows } = useOutputs();
  const used = directOutputs(s, ch.id);
  const sides: (0 | 1)[] = ch.stereo ? [0, 1] : [0];
  const outName = (i: number) => names?.[i] ?? `Out ${i + 1}`;
  const pick = (side: 0 | 1, v: string) => {
    for (const u of used.filter((u) => u.side === side)) setOutput(useConsole.getState(), u.out, null);
    if (v !== '') setOutput(useConsole.getState(), Number(v), { src: ch.id, side });
  };
  return (
    <div className="ins-row direct-out">
      <span className="ins-label" title="Send this channel straight to an interface output (patched in I/O › Routing › OUTPUT too)">DIRECT</span>
      {sides.map((side) => {
        const cur = used.find((u) => u.side === side);
        return (
          <select key={side} className="direct-dest" value={cur ? String(cur.out) : ''} onChange={(e) => pick(side, e.target.value)} title={ch.stereo ? (side ? 'Right' : 'Left') : 'Output'}>
            <option value="">{ch.stereo ? (side ? 'R: off' : 'L: off') : 'Off'}</option>
            {Array.from({ length: rows }, (_, i) => {
              const o = s.io.outputPatch[i];
              const taken = o && o.src !== ch.id ? ` (now ${o.src})` : '';
              return <option key={i} value={i}>{(ch.stereo ? (side ? 'R → ' : 'L → ') : '') + outName(i) + (i >= max ? ' (not connected)' : '') + taken}</option>;
            })}
          </select>
        );
      })}
      {used.length > 0 && <DirectTapSelect ch={ch} />}
    </div>
  );
}
