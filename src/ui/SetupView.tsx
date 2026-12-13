import { useState } from 'react';
import { describeAction } from '../core/actions';
import { LAYER_SLOTS, newId } from '../core/defaults';
import { useConsole } from '../core/store';
import type { Layer } from '../core/types';
import { StripRefSelect } from './Pages';
import { deletePage } from '../core/layers';
import { KeyEditor } from './UserKeys';
import { PluginsPanel } from './NativePanel';
import { MidiPanel } from './PatchView';
import { SurfacesPanel } from './SurfacesPanel';
import { LineCheckPanel } from './LineCheckPanel';
import { OscPanel } from './OscPanel';
import { RemotePanel } from './RemotePanel';


function LayerEditor() {
  const s = useConsole();
  const [sel, setSel] = useState(s.currentLayer);
  const layer = s.layers.find((l) => l.id === sel) ?? s.layers[0];
  const setLayers = (layers: Layer[]) => s.update(() => ({ layers }));
  const upLayer = (p: Partial<Layer>) => setLayers(s.layers.map((l) => (l.id === layer.id ? { ...l, ...p } : l)));

  return (
    <div className="panel">
      <div className="panel-title">Fader pages</div>
      <div className="row wrap">
        {s.layers.map((l) => (
          <button key={l.id} className={'layer-btn' + (l.id === layer?.id ? ' on' : '')} onClick={() => setSel(l.id)}>
            {l.name}
          </button>
        ))}
        <button
          onClick={() => {
            const id = newId('L');
            setLayers([...s.layers, { id, name: `Layer ${s.layers.length + 1}`, slots: Array(LAYER_SLOTS).fill(null) }]);
            setSel(id);
          }}
        >
          + New layer
        </button>
      </div>
      {layer && (
        <>
          <div className="row">
            <input value={layer.name} onChange={(e) => upLayer({ name: e.target.value })} />
            <button
              onClick={() => {
                const id = newId('L');
                setLayers([...s.layers, { ...structuredClone(layer), id, name: layer.name + ' copy' }]);
                setSel(id);
              }}
            >
              Duplicate
            </button>
            <button
              disabled={s.layers.length <= 1}
              onClick={() => {
                const rest = s.layers.filter((l) => l.id !== layer.id);
                s.update((st) => deletePage(st, layer.id));
                setSel(rest[0].id);
              }}
            >
              Delete
            </button>
          </div>
          <div className="slot-grid">
            {layer.slots.map((r, i) => (
              <label key={i} className="slot">
                <span className="hint">Fader {i + 1}</span>
                <StripRefSelect value={r} onChange={(ref) => upLayer({ slots: layer.slots.map((x, j) => (j === i ? ref : x)) })} />
              </label>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function KeyList() {
  const s = useConsole();
  const [edit, setEdit] = useState<string | null>(null);
  return (
    <div className="panel">
      <div className="panel-title">User keys</div>
      {edit ? (
        <KeyEditor id={edit} onClose={() => setEdit(null)} />
      ) : (
        <table className="list">
          <tbody>
            {s.userKeys.map((k, i) => (
              <tr key={k.id} onClick={() => setEdit(k.id)} className="clickable">
                <td>{i + 1}</td>
                <td>
                  <span className="dot" style={{ background: k.color }} /> {k.label.replace('\n', ' ')}
                </td>
                <td className="hint">{k.actions.map((a) => describeAction(s, a)).join(' → ') || '—'}</td>
                <td>{k.mode === 'momentary' ? 'MOM' : ''}</td>
                <td>
                  <code>{k.hotkey ?? ''}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function MeteringPanel() {
  const s = useConsole();
  const y = s.meterYellowDb ?? -10;
  return (
    <div className="panel">
      <div className="panel-title">Metering</div>
      <div className="meter-point">
        <span className="meter-point-label">Channel meters show the signal</span>
        <div className="meter-point-options" role="radiogroup" aria-label="Meter point">
          {([
            [0, 'Before gain', 'The raw input: is the preamp level right?'],
            [1, 'After gain', 'After the input gain, before any plugin (default: what comes in, not what plugins make of it)'],
            [2, 'After plugins', 'After the whole plugin rack, before the fader'],
            [3, 'After fader', 'What the channel sends to the mix'],
          ] as const).map(([v, label, about]) => (
            <button key={v} role="radio" aria-checked={(s.meterPoint ?? 1) === v} className={'meter-point-btn' + ((s.meterPoint ?? 1) === v ? ' on' : '')} title={about} onClick={() => s.update(() => ({ meterPoint: v }))}>
              <b>{label}</b>
              <span className="hint">{about}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="row wrap">
        <span>Meters turn yellow at</span>
        <select value={y} onChange={(e) => s.update(() => ({ meterYellowDb: Number(e.target.value) }))}>
          <option value={-10}>-10 dBFS (Waves LV1)</option>
          <option value={-18}>-18 dBFS (dLive, Wing, M32, CL)</option>
          <option value={-12}>-12 dBFS</option>
          <option value={-20}>-20 dBFS (EBU-style)</option>
        </select>
      </div>
    </div>
  );
}

type SetupSection = 'keys' | 'linecheck' | 'metering' | 'plugins' | 'surfaces';
const SETUP_SECTIONS: [SetupSection, string][] = [
  ['keys', 'Keys & pages'],
  ['linecheck', 'Line check'],
  ['metering', 'Metering'],
  ['plugins', 'Plugins'],
  ['surfaces', 'Control surfaces'],
];

export function SetupView() {
  const [section, setSection] = useState<SetupSection>(() => {
    try {
      const v = localStorage.getItem('merge.setup.section') as SetupSection;
      return SETUP_SECTIONS.some(([id]) => id === v) ? v : 'keys';
    } catch {
      return 'keys';
    }
  });
  const choose = (x: SetupSection) => {
    setSection(x);
    try {
      localStorage.setItem('merge.setup.section', x);
    } catch {
      /* storage unavailable */
    }
  };
  return (
    <div className="page io-page setup-page">
      <nav className="io-sections" aria-label="Setup section">
        {SETUP_SECTIONS.map(([id, label]) => (
          <button key={id} className={'io-sec' + (section === id ? ' on' : '')} onClick={() => choose(id)}>
            {label}
          </button>
        ))}
      </nav>
      {section === 'keys' && (
        <div className="setup-fill grid2">
          <KeyList />
          <LayerEditor />
        </div>
      )}
      {section === 'linecheck' && <div className="setup-fill"><LineCheckPanel /></div>}
      {section === 'metering' && <div className="setup-fill"><MeteringPanel /></div>}
      {section === 'plugins' && <div className="setup-fill"><PluginsPanel /></div>}
      {section === 'surfaces' && (
        <div className="setup-fill grid2">
          <SurfacesPanel />
          <div className="col">
            <MidiPanel />
            <OscPanel />
            <RemotePanel />
          </div>
        </div>
      )}
    </div>
  );
}
