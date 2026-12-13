import { useEffect, useState } from 'react';
import { sendNative, useNative } from '../native/bridge';
import { Toggle } from './controls';

/** Booth remote: watch the console from another computer's browser; a PIN unlocks faders and mutes. */
export function RemotePanel() {
  const r = useNative((n) => n.remote);
  const connected = useNative((n) => n.status === 'connected');
  const [port, setPort] = useState(String(r?.port ?? 18680));
  const [pin, setPin] = useState(r?.pin ?? '');
  useEffect(() => setPort(String(r?.port ?? 18680)), [r?.port]);
  useEffect(() => setPin(r?.pin ?? ''), [r?.pin]);
  const apply = (enabled: boolean, p = Number(port), newPin = pin) => sendNative({ type: 'remote.config', enabled, port: p, pin: newPin });
  return (
    <div className="panel">
      <div className="panel-title row between">
        <span>Booth remote</span>
        <Toggle on={!!r?.enabled} onClick={() => apply(!r?.enabled)} title="Let a browser on another computer on this network watch the console">
          {r?.enabled ? 'On' : 'Off'}
        </Toggle>
      </div>
      {!connected && <p className="hint">Needs the Merge engine.</p>}
      <p className="hint">Watch this console from another computer: faders, mutes, meters, loudness and engine health. View only, unless the PIN is entered there.</p>
      <div className="row">
        <label className="hint" htmlFor="remote-port">Port</label>
        <input id="remote-port" type="number" min={1024} max={65535} value={port} style={{ width: '6em' }} onChange={(e) => setPort(e.target.value)} onBlur={() => r?.enabled && Number(port) !== r.port && apply(true)} />
        <label className="hint" htmlFor="remote-pin">Control PIN</label>
        <input
          id="remote-pin"
          inputMode="numeric"
          placeholder="none: view only"
          value={pin}
          maxLength={8}
          style={{ width: '9em' }}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
          onBlur={() => pin !== (r?.pin ?? '') && apply(!!r?.enabled, Number(port), pin)}
        />
      </div>
      {r?.error && <p className="hint"><b className="err">{r.error}</b></p>}
      {r?.enabled && r.listening && (
        <>
          <p className="hint">On the booth computer, open a browser to:</p>
          {r.urls.length ? (
            <ul className="remote-urls">
              {r.urls.map((u) => (
                <li key={u}><code>{u}</code></li>
              ))}
            </ul>
          ) : (
            <p className="hint">This computer has no network address right now.</p>
          )}
          <p className="hint">
            {r.viewers === 0 ? 'No one is watching.' : `${r.viewers} watching${r.controllers ? `, ${r.controllers} with control` : ''}.`}
          </p>
        </>
      )}
      <p className="hint">Both computers must be on the same network. The console lock blocks remote moves too. Changing the PIN takes control away from everyone.</p>
    </div>
  );
}
