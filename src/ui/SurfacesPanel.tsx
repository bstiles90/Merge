// Setup: control surfaces (Mackie Control / HUI / generic MIDI) and network MIDI.

import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { newId } from '../core/defaults';
import { useConsole } from '../core/store';
import { connectNetworkMidi, disconnectNetworkMidi, enableWebMidi, requestMidiList, useMidiIo } from '../control/surface/io';
import { stripData, surfaceStrips } from '../control/surface/model';
import { moveBank, PROTOCOL_LABEL, stripsFor, updateSurfaceSettings, useSurfaceLive, useSurfaceSettings, type SurfaceConfig, type SurfaceProtocol } from '../control/surface/surfaces';

const PROTOCOLS: SurfaceProtocol[] = ['mackie', 'mackie-xt', 'hui', 'midi'];

function PortSelect({ value, options, onChange }: { value: string; options: string[]; onChange: (v: string) => void }) {
  const list = value && !options.includes(value) ? [value, ...options] : options;
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">— none —</option>
      {list.map((p) => (
        <option key={p} value={p}>
          {p}
          {p === value && !options.includes(p) ? ' (not connected)' : ''}
        </option>
      ))}
    </select>
  );
}

/** A port name that looks like the same device as `name` (in/out pairs share most of their name). */
function guessPort(list: string[], name: string) {
  if (list.includes(name)) return name;
  const base = name.replace(/\b(in|out|input|output)\b/gi, '').trim().toLowerCase();
  return list.find((x) => x.replace(/\b(in|out|input|output)\b/gi, '').trim().toLowerCase() === base) ?? '';
}

export function SurfacesPanel() {
  const io = useMidiIo();
  const st = useSurfaceSettings();
  const live = useSurfaceLive(useShallow((l) => ({ bank: l.bank, mode: l.mode, lastIn: l.lastIn, alive: l.alive })));
  const total = useConsole((s) => surfaceStrips(s).length);
  useConsole((s) => s.layers); // redraw the bank readout when pages change
  const [addr, setAddr] = useState('');
  useEffect(() => requestMidiList(), [io.backend]); // list this computer's MIDI ports

  const update = (id: string, patch: Partial<SurfaceConfig>) =>
    updateSurfaceSettings((x) => ({ surfaces: x.surfaces.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
  const add = (protocol: SurfaceProtocol) => {
    const used = new Set(st.surfaces.map((c) => c.input));
    const input = io.inputs.find((p) => !used.has(p)) ?? '';
    const position = protocol === 'mackie-xt' ? Math.max(1, ...st.surfaces.map((c) => c.position + 1)) : 0;
    updateSurfaceSettings((x) => ({
      surfaces: [...x.surfaces, { id: newId('surf'), name: PROTOCOL_LABEL[protocol], protocol, input, output: guessPort(io.outputs, input), position, enabled: true }],
    }));
  };
  const units = Math.max(1, ...st.surfaces.filter((c) => c.enabled && c.protocol !== 'midi').map((c) => c.position + 1));
  const first = live.bank + 1;
  const last = Math.min(total, live.bank + units * 8);
  const net = io.net;
  const recently = (port: string) => Date.now() - (live.lastIn[port] ?? 0) < 1500;

  return (
    <div className="panel surfaces-panel">
      <div className="panel-title">Control surfaces</div>
      {io.backend === 'none' ? (
        <div className="row wrap">
          <span className="hint">MIDI comes through the Merge app's engine. In a browser on its own:</span>
          <button onClick={() => enableWebMidi()}>Enable Web MIDI</button>
          {io.webError && <span className="hint err">{io.webError}</span>}
        </div>
      ) : (
        <p className="hint">
          {io.backend === 'native' ? 'MIDI ports on this computer' : 'Web MIDI'}: {io.inputs.length} in · {io.outputs.length} out
        </p>
      )}

      {st.surfaces.map((c) => {
        const strips = stripsFor(c, live.bank);
        const s = useConsole.getState();
        const names = strips.map((r) => (r ? stripData(s, r)?.name ?? '' : '')).filter(Boolean);
        return (
          <div key={c.id} className={'surface-row' + (c.enabled ? '' : ' off')}>
            <div className="row wrap">
              <span className={'surf-dot' + (recently(c.input) ? ' on' : '')} title={recently(c.input) ? 'Receiving' : 'Nothing received lately'} />
              <input className="surf-name" value={c.name} onChange={(e) => update(c.id, { name: e.target.value })} />
              <select value={c.protocol} onChange={(e) => update(c.id, { protocol: e.target.value as SurfaceProtocol })}>
                {PROTOCOLS.map((p) => (
                  <option key={p} value={p}>{PROTOCOL_LABEL[p]}</option>
                ))}
              </select>
              <label className="chk">
                <input type="checkbox" checked={c.enabled} onChange={(e) => update(c.id, { enabled: e.target.checked })} /> On
              </label>
              <button className="icon-btn" title="Remove" onClick={() => updateSurfaceSettings((x) => ({ surfaces: x.surfaces.filter((y) => y.id !== c.id) }))}>✕</button>
            </div>
            <div className="row wrap">
              <span className="hint">In</span>
              <PortSelect value={c.input} options={io.inputs} onChange={(v) => update(c.id, { input: v, output: c.output || guessPort(io.outputs, v) })} />
              <span className="hint">Out</span>
              <PortSelect value={c.output} options={io.outputs} onChange={(v) => update(c.id, { output: v })} />
              {c.protocol !== 'midi' && (
                <>
                  <span className="hint">Strips</span>
                  <select value={c.position} onChange={(e) => update(c.id, { position: Number(e.target.value) })}>
                    {[0, 1, 2, 3, 4, 5].map((p) => (
                      <option key={p} value={p}>{`${p * 8 + 1}–${p * 8 + 8} of the bank`}</option>
                    ))}
                  </select>
                </>
              )}
            </div>
            {c.protocol === 'hui' && c.enabled && (
              <p className="hint">{Date.now() - (live.alive[c.id] ?? 0) < 3000 ? 'HUI: online' : 'HUI: waiting for the surface to answer (is it in HUI mode?)'}</p>
            )}
            {c.protocol !== 'midi' && c.enabled && <p className="hint surf-strips">{names.length ? names.join(' · ') : 'No strips here: bank left'}</p>}
          </div>
        );
      })}
      <div className="row wrap">
        <span className="hint">Add</span>
        {PROTOCOLS.map((p) => (
          <button key={p} onClick={() => add(p)}>+ {PROTOCOL_LABEL[p]}</button>
        ))}
      </div>

      {st.surfaces.some((c) => c.enabled && c.protocol !== 'midi') && (
        <div className="row wrap surf-bank">
          <button onClick={() => moveBank(-8)}>◀ Bank</button>
          <span>
            Strips <b>{first}–{last}</b> of {total} · V-pots: <b>{live.mode === 'pan' ? 'Pan' : 'Input gain'}</b>
          </span>
          <button onClick={() => moveBank(8)}>Bank ▶</button>
          <label className="chk">
            <input type="checkbox" checked={st.followPage} onChange={(e) => updateSurfaceSettings(() => ({ followPage: e.target.checked }))} /> Follow the page on screen
          </label>
        </div>
      )}

      <div className="panel-sub">Network MIDI (RTP-MIDI / Bonjour)</div>
      {io.backend !== 'native' ? (
        <p className="hint">Network MIDI runs in the Merge app.</p>
      ) : (
        <>
          <div className="row wrap">
            <label className="chk">
              <input type="checkbox" checked={st.network.enabled} onChange={(e) => updateSurfaceSettings((x) => ({ network: { ...x.network, enabled: e.target.checked } }))} />{' '}
              {net?.system ? 'Turn on the macOS network session' : 'Run a network MIDI session'}
            </label>
            {!net?.system && (
              <input
                className="surf-name"
                value={st.network.name}
                title="The name surfaces and other computers see"
                onChange={(e) => updateSurfaceSettings((x) => ({ network: { ...x.network, name: e.target.value } }))}
              />
            )}
          </div>
          {net?.enabled && (
            <p className="hint">
              {net.system ? `macOS session "${net.name}"` : `Session "${net.name}"`} on UDP {net.port}
              {net.bonjour ? ', visible over Bonjour' : ' (not advertised: connect from the device by address)'}. Its MIDI port: <b>{net.portName || '—'}</b> — pick it as a
              surface's In and Out above.
            </p>
          )}
          {net?.enabled &&
            net.peers.map((p) => (
              <div key={p.address + p.port} className="row">
                <span className={'surf-dot' + (p.connected ? ' on' : '')} />
                <span>{p.name}</span>
                <span className="hint">{p.address}{p.port ? `:${p.port}` : ''} {p.connected ? '' : '(connecting…)'}</span>
                <button className="icon-btn" title="Disconnect" onClick={() => disconnectNetworkMidi(p.address)}>✕</button>
              </div>
            ))}
          {net?.enabled && (
            <div className="row wrap">
              <input placeholder="Device address, e.g. 192.168.1.40:5004" value={addr} onChange={(e) => setAddr(e.target.value)} />
              <button
                disabled={!addr.trim()}
                onClick={() => {
                  const [host, port] = addr.trim().split(':');
                  connectNetworkMidi(host, Number(port) || 5004);
                  updateSurfaceSettings((x) => ({ network: { ...x.network, hosts: [...x.network.hosts.filter((h) => h.host !== host), { host, port: Number(port) || 5004 }] } }));
                  setAddr('');
                }}
              >
                Connect
              </button>
            </div>
          )}
          {net?.enabled && st.network.hosts.length > 0 && (
            <div className="row wrap">
              <span className="hint">Recent:</span>
              {st.network.hosts.map((h) => (
                <button key={h.host} onClick={() => connectNetworkMidi(h.host, h.port)}>{h.host}:{h.port}</button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
