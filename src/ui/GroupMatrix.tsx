// DCA and mute-group membership: which channels each group controls (a view of the Routing page).

import { useConsole } from '../core/store';
import { channelLabels, Pager, usePages } from './Pager';
import { visibleChannels } from '../core/channels';

export function GroupMatrix() {
  const s = useConsole();
  const toggle = (chId: string, field: 'muteGroups' | 'dcas', gid: string) =>
    s.updateChannel(chId, (c) => ({ [field]: c[field].includes(gid) ? c[field].filter((x) => x !== gid) : [...c[field], gid] }));
  const shown = visibleChannels(s);
  const rows = usePages(shown, 16, 'setup.groups');
  return (
    <div className="panel">
      <div className="panel-title row between">
        <span>Mute groups &amp; DCAs</span>
        <Pager labels={channelLabels(shown)} page={rows.page} onPage={rows.setPage} />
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
            {rows.slice.map((c) => (
              <tr key={c.id}>
                <td className="row-label">
                  <span className="dot" style={{ background: c.color }} /> {c.id.replace('ch', '')} {c.name}
                </td>
                {s.muteGroups.map((g) => (
                  <td key={g.id}>
                    <button className={'cell mg' + (c.muteGroups.includes(g.id) ? ' on' : '')} onClick={() => toggle(c.id, 'muteGroups', g.id)} />
                  </td>
                ))}
                <td className="sep" />
                {s.dcas.map((d) => (
                  <td key={d.id}>
                    <button className={'cell' + (c.dcas.includes(d.id) ? ' on' : '')} onClick={() => toggle(c.id, 'dcas', d.id)} />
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

