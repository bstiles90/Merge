import { useEffect, useState } from 'react';
import { sendNative, useNative } from '../native/bridge';
import { Toggle } from './controls';

const ADDRESSES: [string, string][] = [
  ['/merge/go · /merge/back', 'Fire the standby cue / go back one'],
  ['/merge/cue <number or name>', 'Recall a cue'],
  ['/merge/key/<n> [1|0]', 'User key n (1 press, 0 release, nothing = tap)'],
  ['/merge/ch/<n>/fader <dB>', 'Also bus/<n>, dca/<n>, main'],
  ['/merge/ch/<n>/level <0–1>', 'Fader position (TouchOSC faders)'],
  ['/merge/ch/<n>/mute [1|0]', 'Also solo (channels); nothing = toggle'],
  ['/merge/play · stop · record · marker', 'Transport'],
  ['/merge/plugins/bypass [1|0]', 'Also plugins/safe, lock, talkback, dim'],
];

/** OSC in: Bitfocus Companion, TouchOSC, QLab. */
export function OscPanel() {
  const osc = useNative((n) => n.osc);
  const connected = useNative((n) => n.status === 'connected');
  const [port, setPort] = useState(String(osc?.port ?? 8000));
  useEffect(() => setPort(String(osc?.port ?? 8000)), [osc?.port]);
  const apply = (enabled: boolean, p = Number(port)) => sendNative({ type: 'osc.config', enabled, port: p });
  return (
    <div className="panel">
      <div className="panel-title row between">
        <span>OSC control</span>
        <Toggle on={!!osc?.enabled} onClick={() => apply(!osc?.enabled)} title="Listen for OSC from Companion, TouchOSC or QLab (on this Mac and the network)">
          {osc?.enabled ? 'On' : 'Off'}
        </Toggle>
      </div>
      {!connected && <p className="hint">Needs the Merge engine.</p>}
      <div className="row">
        <label className="hint" htmlFor="osc-port">UDP port</label>
        <input id="osc-port" type="number" min={1024} max={65535} value={port} style={{ width: '6em' }} onChange={(e) => setPort(e.target.value)} onBlur={() => osc?.enabled && Number(port) !== osc.port && apply(true)} />
        <span className="hint">
          {osc?.error ? <b className="err">{osc.error}</b> : osc?.listening ? `Listening on ${osc.port}` : 'Not listening'}
        </span>
      </div>
      {osc?.last && <p className="hint">Last: <code>{osc.last}</code></p>}
      <table className="list osc-list">
        <tbody>
          {ADDRESSES.map(([a, d]) => (
            <tr key={a}>
              <td><code>{a}</code></td>
              <td className="hint">{d}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">The console lock blocks OSC too (except /merge/lock).</p>
    </div>
  );
}
