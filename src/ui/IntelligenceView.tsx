// Merge Intelligence Beta only: the Intelligence page. The balance mover (Watch / Ride: group
// fader moves toward a Sound Profile from the Lab), then the plugin list (staircase F2): what is
// on each strip, what Merge proposes each plugin is for, and every parameter it reports.

import { useMemo, useState } from 'react';
import { useConsole } from '../core/store';
import { buildInventory, type Hint, type InventoryInsert } from '../intelligence/inventory';
import { sendNative, useNative } from '../native/bridge';
import { EMBEDDED } from '../native/embedded';
import { BalancePanel } from './BalancePanel';

const HINT_LABEL: Record<Hint, string> = { candidate: 'candidate', never: 'never', context: '', meter: 'meter (read only)' };
const HINT_STYLE: Record<Hint, React.CSSProperties> = {
  candidate: { color: 'var(--accent)', fontWeight: 700 },
  never: { color: 'var(--dim)' },
  context: {},
  meter: { color: 'var(--text-secondary)', fontStyle: 'italic' },
};

function PluginCard({ ins, onlyCandidates }: { ins: InventoryInsert; onlyCandidates: boolean }) {
  const [open, setOpen] = useState(false);
  const params = onlyCandidates ? ins.params.filter((p) => p.hint === 'candidate') : ins.params;
  const status = ins.error ? `not loaded: ${ins.error}` : ins.loaded ? `${ins.params.length} parameters` : 'not loaded yet';
  return (
    <div className="section">
      <div className="section-title" style={{ cursor: 'pointer' }} onClick={() => setOpen(!open)}>
        <span>{open ? '▾' : '▸'} {ins.order}. {ins.plugin}</span>
        <span className="hint" style={{ textTransform: 'none', fontWeight: 400 }}>
          {[ins.vendor, ins.version, ins.format].filter(Boolean).join(' · ')}{ins.bypass ? ' · bypassed' : ''}{ins.intelOnly ? ' · INTEL ONLY (runs under Rosetta)' : ''}
        </span>
      </div>
      <div className="hint">
        Proposed: <b>{ins.proposed.role}</b> — {ins.proposed.meaning}. {status}.
      </div>
      {open && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
          <thead>
            <tr className="hint" style={{ textAlign: 'left' }}>
              <th>#</th><th>Parameter</th><th>Value</th><th>Units</th><th>Hint</th>
            </tr>
          </thead>
          <tbody>
            {params.map((p) => (
              <tr key={p.id + ':' + p.index}>
                <td className="hint">{p.index}</td>
                <td>{p.name}</td>
                <td>{p.text}</td>
                <td className="hint">{p.label}</td>
                <td style={HINT_STYLE[p.hint]}>{HINT_LABEL[p.hint]}</td>
              </tr>
            ))}
            {!params.length && <tr><td colSpan={5} className="hint">{ins.loaded ? 'No parameters to show.' : 'Parameters appear once the plugin has loaded.'}</td></tr>}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function IntelligenceView() {
  const s = useConsole();
  const inserts = useNative((n) => n.inserts);
  const [onlyCandidates, setOnlyCandidates] = useState(false);
  const inv = useMemo(() => buildInventory(s, inserts, `Merge ${__MERGE_VERSION__}`), [s, inserts]);

  const save = () => {
    const text = JSON.stringify(inv, null, 2);
    const name = `${s.showName || 'Show'} - plugin list.json`;
    if (EMBEDDED) sendNative({ type: 'intel.save', name, text });
    else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      a.download = name;
      a.click();
      URL.revokeObjectURL(a.href);
    }
  };

  return (
    <div className="page" style={{ display: 'flex', flexDirection: 'column' }}>
      <BalancePanel />
      <div className="panel">
        <div className="panel-title">Intelligence · plugin list</div>
        <div className="hint">
          Research build. This page only reads: it never changes your mix. Roles and hints are proposals for you to
          confirm; no plugin is permitted for Intelligence yet. Saved lists hold plugin names and parameter values,
          no audio, plugin presets or file paths.
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <button onClick={save} disabled={!inv.strips.length}>Save plugin list…</button>
          <label className="hint" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <input type="checkbox" checked={onlyCandidates} onChange={(e) => setOnlyCandidates(e.target.checked)} />
            candidate parameters only
          </label>
        </div>
      </div>
      {!inv.strips.length && <div className="panel hint">No plugins in this show yet.</div>}
      {inv.strips.map((st) => (
        <div key={st.strip} className="panel">
          <div className="panel-title">
            {st.name} <span className="hint" style={{ textTransform: 'none' }}>({st.strip}{st.inputGainDb !== undefined ? `, input ${st.inputGainDb.toFixed(1)} dB` : ''})</span>
          </div>
          {st.compressionChain.length > 1 && (
            <div className="hint">
              Staged compression, adjusted as a whole:{' '}
              <b>{st.compressionChain.map((id) => st.inserts.find((i) => i.slotId === id)?.plugin).join(' → ')}</b>
            </div>
          )}
          {st.inserts.map((ins) => <PluginCard key={ins.slotId} ins={ins} onlyCandidates={onlyCandidates} />)}
        </div>
      ))}
    </div>
  );
}
