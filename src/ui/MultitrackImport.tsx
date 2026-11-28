// Multitrack import review: before any file goes on the timeline, the engineer sees which channel
// each file is proposed for (and how sure Merge is), changes any of them, and confirms. Confirmed
// pairings are remembered in the show, so the next recording from the same recorder maps itself.

import { useMemo, useState } from 'react';
import { useConsole } from '../core/store';
import { clipsForAssignments, proposeMultitrack, rememberAssignments, type MatchReason } from '../core/multitrackMatch';
import { askPeaks, useNative } from '../native/bridge';

const REASON: Record<MatchReason, string> = { remembered: 'remembered', name: 'name match', none: '' };

export function MultitrackImport() {
  const files = useNative((n) => n.pendingMultitrack);
  if (!files?.length) return null;
  return <Review key={files.map((f) => f.file).join('|')} />;
}

function Review() {
  const files = useNative((n) => n.pendingMultitrack)!;
  const s = useConsole();
  const proposals = useMemo(() => proposeMultitrack(s.channels, files, s.multitrackNames), [files]); // eslint-disable-line react-hooks/exhaustive-deps
  const [choice, setChoice] = useState<(string | null)[]>(() => proposals.map((p) => p.channelId));
  const [remember, setRemember] = useState(true);
  const close = () => useNative.setState({ pendingMultitrack: undefined });

  const used = new Map<string, number>();
  choice.forEach((c) => c && used.set(c, (used.get(c) ?? 0) + 1));
  const clash = [...used.values()].some((n) => n > 1);
  const assigned = choice.filter(Boolean).length;
  const hasClips = (id: string) => s.clips.some((c) => c.trackId === id);

  const apply = () => {
    const assign = files.map((file, i) => ({ file, channelId: choice[i] }));
    const clips = clipsForAssignments(assign, 0);
    s.update((x) => ({ clips: [...x.clips, ...clips], ...(remember ? { multitrackNames: rememberAssignments(x.multitrackNames, assign, x.channels) } : {}) }));
    const left = files.length - clips.length;
    useNative.setState({ pendingMultitrack: undefined, notice: `Imported ${clips.length} track${clips.length === 1 ? '' : 's'}${left ? `; ${left} left out` : ''}` });
    askPeaks(useConsole.getState());
  };

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div className="panel" style={{ width: 'min(720px, 94vw)', maxHeight: '86vh' }}>
        <div className="panel-title">Import multitrack: {files.length} files</div>
        <div className="hint">
          Check where each file goes. Files with no good match are left out unless you pick a channel. All files start together.
        </div>
        <div style={{ overflow: 'auto', flex: 1, minHeight: 0 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr className="hint" style={{ textAlign: 'left' }}><th>File</th><th>Channel</th><th></th></tr>
            </thead>
            <tbody>
              {files.map((f, i) => {
                const c = choice[i];
                const p = proposals[i];
                const dup = !!c && (used.get(c) ?? 0) > 1;
                return (
                  <tr key={f.file}>
                    <td style={{ padding: '2px 6px 2px 0' }}>{f.name}</td>
                    <td>
                      <select value={c ?? ''} onChange={(e) => setChoice(choice.map((x, k) => (k === i ? e.target.value || null : x)))} style={dup ? { borderColor: 'var(--mute, #c33)' } : undefined}>
                        <option value="">— leave out —</option>
                        {s.channels.map((ch) => (
                          <option key={ch.id} value={ch.id}>{ch.name || ch.id}{hasClips(ch.id) ? ' (has audio)' : ''}</option>
                        ))}
                      </select>
                    </td>
                    <td className="hint">{dup ? 'same channel twice' : c && c === p.channelId ? `${REASON[p.reason]}${p.reason === 'name' && p.score < 0.8 ? ' (check)' : ''}` : c ? 'your choice' : 'no match'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <label className="hint" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          remember these for the next import into this show
        </label>
        <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
          <button onClick={close}>Cancel</button>
          <button className="go" disabled={clash || !assigned} onClick={apply}>
            {clash ? 'Two files on one channel' : `Import ${assigned} track${assigned === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  );
}
