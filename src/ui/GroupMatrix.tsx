// DCA and mute-group membership: which strips each group controls (a view of the Routing page).
// Any strip can be in a DCA or a mute group: channels and buses (groups, auxes, FX returns).

import { useState } from 'react';
import { createdBuses } from '../core/buses';
import { useConsole } from '../core/store';
import { channelLabels, Pager, rangeLabels, usePages } from './Pager';
import { visibleChannels } from '../core/channels';

type Row = { kind: 'channel' | 'bus'; id: string; num: string; name: string; color: string; muteGroups: string[]; dcas: string[] };

export function GroupMatrix() {
  const s = useConsole();
  const [kind, setKind] = useState<'channel' | 'bus'>(() => {
    try { return localStorage.getItem('merge.groups.kind') === 'bus' ? 'bus' : 'channel'; } catch { return 'channel'; }
  });
  const pick = (k: 'channel' | 'bus') => { setKind(k); try { localStorage.setItem('merge.groups.kind', k); } catch { /* fine */ } };
  const toggle = (r: Row, field: 'muteGroups' | 'dcas', gid: string) => {
    const has = r[field].includes(gid);
    const next = has ? r[field].filter((x) => x !== gid) : [...r[field], gid];
    if (r.kind === 'channel') s.updateChannel(r.id, { [field]: next });
    else s.updateBus(r.id, { [field]: next });
  };
  const chans = visibleChannels(s);
  const buses = createdBuses(s);
  const list: Row[] = kind === 'channel'
    ? chans.map((c) => ({ kind: 'channel', id: c.id, num: c.id.replace('ch', ''), name: c.name, color: c.color, muteGroups: c.muteGroups, dcas: c.dcas }))
    : buses.map((b) => ({ kind: 'bus', id: b.id, num: `B${b.id.slice(3)}`, name: b.name, color: b.color, muteGroups: b.muteGroups, dcas: b.dcas ?? [] }));
  const rows = usePages(list, 16, `setup.groups.${kind}`);
  return (
    <div className="panel">
      <div className="panel-title row between">
        <span className="row">
          Mute groups &amp; DCAs
          <span className="seg">
            <button className={kind === 'channel' ? 'on' : ''} onClick={() => pick('channel')}>Channels</button>
            <button className={kind === 'bus' ? 'on' : ''} onClick={() => pick('bus')} title="Groups, auxes and FX returns can be in DCAs and mute groups too">Buses</button>
          </span>
        </span>
        <Pager labels={kind === 'channel' ? channelLabels(chans) : rangeLabels(buses.length).map((l) => `Buses ${l}`)} page={rows.page} onPage={rows.setPage} />
      </div>
      <div className="matrix-wrap">
        <table className="matrix">
          <thead>
            <tr>
              <th />
              {s.muteGroups.map((g) => (
                <th key={g.id}>
                  <input className="mini-input" value={g.name} onChange={(e) => s.updateMuteGroup(g.id, { name: e.target.value })} />
                </th>
              ))}
              <th className="sep" />
              {s.dcas.map((d) => (
                <th key={d.id}>
                  <input className="mini-input" value={d.name} onChange={(e) => s.updateDca(d.id, { name: e.target.value })} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice.length === 0 && (
              <tr><td className="hint" colSpan={s.muteGroups.length + s.dcas.length + 2}>{kind === 'bus' ? 'No buses yet (New bus in I/O › Buses).' : 'No channels in use.'}</td></tr>
            )}
            {rows.slice.map((r) => (
              <tr key={r.id}>
                <td className="row-label">
                  <span className="dot" style={{ background: r.color }} /> {r.num} {r.name}
                </td>
                {s.muteGroups.map((g) => (
                  <td key={g.id}>
                    <button className={'cell mg' + (r.muteGroups.includes(g.id) ? ' on' : '')} onClick={() => toggle(r, 'muteGroups', g.id)} />
                  </td>
                ))}
                <td className="sep" />
                {s.dcas.map((d) => (
                  <td key={d.id}>
                    <button className={'cell' + (r.dcas.includes(d.id) ? ' on' : '')} onClick={() => toggle(r, 'dcas', d.id)} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
