import { useState, useSyncExternalStore } from 'react';
import { listPlugins, onPluginsChange, pluginsVersion } from '../core/plugins';
import { connectNative, disconnectNative, noteUserDeviceChange, sendNative, useNative } from '../native/bridge';
import { getEngine } from '../audio/engine';
import { describeThroughput, throughLatency } from '../core/latency';
import { useConsole } from '../core/store';
import { EMBEDDED } from '../native/embedded';

export function usePluginsVersion() {
  return useSyncExternalStore(onPluginsChange, pluginsVersion);
}

/** Connect / disconnect the native engine; shared by the top bar and the I/O page. */
export async function toggleNative() {
  const st = useNative.getState();
  if (st.status === 'connected' || st.status === 'connecting') {
    disconnectNative();
    await getEngine()?.ctx.resume();
    return;
  }
  try {
    await connectNative();
    // only one engine renders at a time
    await getEngine()?.ctx.suspend();
  } catch {
    /* status/error shown in the UI */
  }
}

export function NativePanel() {
  const n = useNative();
  usePluginsVersion();
  const connected = n.status === 'connected';
  const d = n.device;
  const mainDelayMs = useConsole((s) => s.main.delayMs);
  const through = d ? throughLatency(d.latencyMs, n.pdc, d.sampleRate, mainDelayMs) : undefined;
  const type = d?.types.find((t) => t.name === d.deviceType) ?? d?.types[0];
  const setDevice = (patch: object) => {
    noteUserDeviceChange(); // the open show remembers the device the engineer chose
    sendNative({ type: 'device.set', deviceType: d?.deviceType ?? type?.name, ...patch });
  };

  return (
    <div className="panel native">
      <div className="panel-title row between">
        <span>Audio device</span>
        <span className={'status-dot ' + n.status}>{n.status === 'connected' ? `v${n.version ?? '?'} connected` : n.status}</span>
      </div>
      {EMBEDDED ? null : (
      <div className="row">
        <input value={n.url} onChange={(e) => useNative.setState({ url: e.target.value })} disabled={connected} style={{ flex: 1 }} />
        <button className={connected ? 'on' : ''} onClick={toggleNative}>
          {connected ? 'Disconnect' : n.status === 'connecting' ? 'Connecting…' : 'Connect'}
        </button>
      </div>
      )}
      {n.error && !EMBEDDED && <p className="error">{n.error}</p>}
      {!connected && !EMBEDDED && (
        <p className="hint">Not connected.</p>
      )}

      {connected && d && (
        <>
          {d.virtual && <p className="hint">No audio interface open.</p>}
          <div className="form-grid">
            <label>Driver</label>
            <select value={d.deviceType ?? ''} onChange={(e) => setDevice({ deviceType: e.target.value })}>
              {d.virtual && <option value="">—</option>}
              {d.types.map((t) => (
                <option key={t.name} value={t.name}>{t.name}</option>
              ))}
            </select>
            <label>Input</label>
            <select value={d.inputDevice ?? ''} onChange={(e) => setDevice({ inputDevice: e.target.value })}>
              <option value="">None</option>
              {type?.inputs.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
            <label>Output</label>
            <select value={d.outputDevice ?? ''} onChange={(e) => setDevice({ outputDevice: e.target.value })}>
              <option value="">None</option>
              {type?.outputs.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
            {d.deviceType === 'CoreAudio' && !!d.inputDevice && !!d.outputDevice && d.inputDevice !== d.outputDevice && (
              <>
                <label title="Two devices run on two clocks. Pick the one that sets the timing; macOS keeps the other in step (drift correction), so nothing slips.">Master clock</label>
                <select value={d.masterClock ?? ''} onChange={(e) => setDevice({ masterClock: e.target.value })}>
                  <option value="input">{d.inputDevice} (input)</option>
                  <option value="output">{d.outputDevice} (output)</option>
                  <option value="">None (bridged, can drop out)</option>
                </select>
              </>
            )}
            <label>Sample rate</label>
            <select value={d.sampleRate} onChange={(e) => setDevice({ sampleRate: Number(e.target.value) })}>
              {(d.sampleRates?.length ? d.sampleRates : [d.sampleRate]).map((r) => <option key={r} value={r}>{r} Hz</option>)}
            </select>
            <label>Buffer</label>
            <select value={d.bufferSize} onChange={(e) => setDevice({ bufferSize: Number(e.target.value) })}>
              {(d.bufferSizes?.length ? d.bufferSizes : [d.bufferSize]).map((b) => <option key={b} value={b}>{b} samples</option>)}
            </select>
          </div>
          <p className="hint">
            {d.inputs.length} in / {d.outputs.length} out
            {d.latencyMs !== undefined && ` · round-trip ≈ ${d.latencyMs.toFixed(1)} ms`}
            {n.pdc > 0 && ` · plugin delay compensation ${n.pdc} samples (${((n.pdc / d.sampleRate) * 1000).toFixed(1)} ms)`}
          </p>
          {through && (
            <p className="through-latency" title="How late the program leaves Merge compared with when its inputs came in: set this as the audio delay in the video switcher (or delay the video by it) to line sound up with picture. Reported by the interface driver; confirm once with a clap or sync test.">
              Input → Main LR out: <b>{describeThroughput(through)}</b>
            </p>
          )}

        </>
      )}
    </div>
  );
}

/** Plugin scanning and the list of what's installed (Setup page). */
export function PluginsPanel() {
  const n = useNative();
  usePluginsVersion();
  const [path, setPath] = useState('');
  const connected = n.status === 'connected';
  const nativePlugins = listPlugins().filter((p) => p.native);
  return (
    <div className="panel plugins-panel">
      <div className="panel-title">Plugins</div>
      {!connected && <p className="hint">Needs the Merge engine.</p>}
      {connected && (
        <>
          <div className="row wrap">
            <button disabled={n.scanning} onClick={() => sendNative({ type: 'plugins.scan', rescan: false })}>Scan for new plugins</button>
            <button disabled={n.scanning} onClick={() => sendNative({ type: 'plugins.scan', rescan: true })}>Full rescan</button>
            <span className="hint">{nativePlugins.length} effects available</span>
          </div>
          {n.scanning && n.scan && (
            <div className="scan">
              <div className="scan-bar"><div style={{ width: `${Math.round(n.scan.progress * 100)}%` }} /></div>
              <span className="hint">
                {n.scan.total ? `Plugin ${n.scan.index} of ${n.scan.total} · ` : ''}
                {n.scan.format} · {n.scan.file.split(/[\\/]/).pop()}
                {(n.scan.seconds ?? 0) >= 2 && ` · ${n.scan.seconds}s`}
              </span>
              {(n.scan.seconds ?? 0) >= 5 && (
                <button className="small" onClick={() => sendNative({ type: 'plugins.skip' })} title="Give up on this plugin (it's skipped until a full rescan)">
                  Skip this plugin
                </button>
              )}
            </div>
          )}
          {!n.scanning && n.scanResult && <p className="hint">{n.scanResult}</p>}
          <div className="row">
            <input placeholder="Add a plugin file… e.g. /Library/Audio/Plug-Ins/VST3/Foo.vst3" value={path} onChange={(e) => setPath(e.target.value)} style={{ flex: 1 }} />
            <button disabled={!path} onClick={() => { sendNative({ type: 'plugins.addFile', path }); setPath(''); }}>Add</button>
          </div>
          {n.blacklisted.length > 0 && (
            <p className="hint">
              Skipped: {n.blacklisted.map((f) => f.split(/[\\/]/).pop()).join(', ')}
            </p>
          )}
          <div className="plugin-list">
            {nativePlugins.map((p) => (
              <div key={p.id} className="plugin-row">
                <span>{p.name}</span>
                <span className="hint">{p.vendor} · {p.format.toUpperCase()} · {p.category}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
