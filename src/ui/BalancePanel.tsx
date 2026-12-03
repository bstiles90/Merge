// Merge Intelligence Beta: the balance mover's panel (top of the Intelligence page). Load a Sound
// Profile from the Lab, check which channels count in which group, and run it in Watch (shows the
// moves it would make) or Ride (makes them: at most 1 dB a second, never past 4 dB, each group's
// move on all its channels like a DCA; moving a fader holds that group for 10 s).

import { useMemo, type CSSProperties } from 'react';
import { GROUP_LABEL, GROUPS, groupFromName, parseProfile, RIDE_LIMIT_DB, RIDE_RATE_DB_PER_S, type Group } from '../intelligence/balance';
import { useConsole } from '../core/store';
import { visibleChannels } from '../core/channels';
import { channelGroups, setIntelMode, setToneOn, useIntel } from '../native/intelRun';
import { TONE_LABELS, TONE_LIMIT_DB, TONE_RATE_DB_PER_S, toneTarget } from '../intelligence/tone';
import { sendNative, useNative } from '../native/bridge';
import { EMBEDDED } from '../native/embedded';

const fmt = (x: number | undefined, unit = '') => (x === undefined || !isFinite(x) ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(1)}${unit}`);

export function BalancePanel() {
  const s = useConsole();
  const intel = useIntel();
  const connected = useNative((n) => n.status === 'connected');
  const profile = s.intelProfile;
  const groups = useMemo(() => channelGroups(s), [s.channels, s.buses]);
  const mode = s.intelMode ?? 'off';
  const members = (g: Group) => s.channels.filter((c) => groups.get(c.id) === g);

  const load = () => {
    if (EMBEDDED) return sendNative({ type: 'intel.open' });
    // the browser preview: pick the file here
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      try {
        const p = parseProfile(await f.text());
        s.update(() => ({ intelProfile: p }));
      } catch (err) {
        useNative.setState({ notice: `${err instanceof Error ? err.message : err}` });
      }
    };
    input.click();
  };

  const view = intel.view;
  const pairs = [...(view?.pairs ?? [])].sort((x, y) => Math.abs(y.now - y.aim) - Math.abs(x.now - x.aim));
  return (
    <div className="panel balance-panel">
      <div className="panel-title row between">
        <span>Intelligence · balance</span>
        <span className="seg intel-mode">
          {(['off', 'watch', 'ride'] as const).map((m) => (
            <button key={m} className={mode === m ? 'on' : ''} disabled={m !== 'off' && (!profile || !connected)} onClick={() => setIntelMode(m)}
              title={m === 'watch' ? 'Shows the moves it would make, changes nothing' : m === 'ride' ? `Makes the moves: at most ${RIDE_RATE_DB_PER_S} dB a second, never past ${RIDE_LIMIT_DB} dB; moving a fader holds its group for 10 s` : 'Off'}>
              {m === 'off' ? 'Off' : m === 'watch' ? 'Watch' : 'Ride'}
            </button>
          ))}
        </span>
      </div>
      <p className="hint">
        Moves whole groups (Vocals, Drums, Bass, Guitars, Keys, Synths) to bring how loud they sit against each other toward a Sound Profile from the Lab, blended with your own balance.
        Each group's move goes on all its channels, like a DCA (the ghost cap on each fader shows it). Watch shows the moves; Ride makes them.
        Inside each group it also moves the channels against each other (snare against overheads) to bring the group's tone toward the profile's stems, without changing the group's level.
      </p>
      <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
        <button onClick={load}>{profile ? 'Load another Sound Profile…' : 'Load Sound Profile…'}</button>
        {profile ? (
          <span className="hint">
            <b>{profile.name}</b> · {profile.groups.map((g) => GROUP_LABEL[g as Group] ?? g).join(', ')} · {profile.references?.length ?? '?'} reference{profile.references?.length === 1 ? '' : 's'}
            {profile.settings?.baselineBlend_beta !== undefined && ` · aims ${Math.round(profile.settings.baselineBlend_beta * 100)}% toward the profile`}
          </span>
        ) : (
          <span className="hint">Pick the profile's <code>profile.json</code> in Documents › Merge Intelligence Lab › <i>your workspace</i> › profiles › <i>the profile</i>.</span>
        )}
      </div>

      <table className="list balance-table">
        <thead>
          <tr><th>Group</th><th>Channels</th><th>Loudness (3 s)</th><th>Playing</th><th>{mode === 'ride' ? 'Riding' : 'Would move'}</th></tr>
        </thead>
        <tbody>
          {GROUPS.map((g) => {
            const m = members(g);
            const v = view?.groups.find((x) => x.g === g);
            const move = mode === 'ride' ? intel.groupOffsets[g] : view?.proposal[g];
            return (
              <tr key={g} className={m.length ? '' : 'dim'}>
                <td><b>{GROUP_LABEL[g]}</b></td>
                <td className="balance-members" title={m.map((c) => c.name).join(', ')}>{m.length ? m.map((c) => c.name).join(', ') : <span className="hint">none: set a channel below</span>}</td>
                <td className="num">{v ? fmt(v.st, ' LUFS') : '—'}</td>
                <td>{v ? (v.active ? '● playing' : <span className="hint">quiet</span>) : '—'}</td>
                <td className="num">{fmt(move, ' dB')}{intel.held[g] ? <span className="hint"> (held: fader moved)</span> : null}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {view && (
        <div className="balance-pairs">
          <div className="section-title">Against the profile ({view.density} arrangement)</div>
          {!pairs.length && <div className="hint">Waiting for at least two groups to play together.</div>}
          {pairs.map((p) => {
            const off = p.now - p.aim;
            const inside = p.now >= p.p25 && p.now <= p.p75;
            return (
              <div key={p.a + p.b} className="balance-pair">
                <span><b>{GROUP_LABEL[p.a]}</b> vs {GROUP_LABEL[p.b]}</span>
                <span className="num">now {fmt(p.now, ' LU')}</span>
                <span className="num hint">profile {fmt(p.target)} ({fmt(p.p25)} to {fmt(p.p75)}) · aiming {fmt(p.aim)}</span>
                <span className={Math.abs(off) <= 1 || inside ? 'lc-ok' : 'lc-warn'}>
                  {Math.abs(off) <= 1 ? 'on target' : `${GROUP_LABEL[p.a]} ${off < 0 ? 'low' : 'high'} by ${Math.abs(off).toFixed(1)}`}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <div className="tone-section">
        <div className="section-title row between">
          <span>Inside the groups (tone)</span>
          <label className="row" style={{ gap: 6 }}>
            <input type="checkbox" checked={intel.toneOn} onChange={(e) => setToneOn(e.target.checked)} />
            Move channels inside groups (at most {TONE_LIMIT_DB} dB each, {TONE_RATE_DB_PER_S} dB a second)
          </label>
        </div>
        {profile && !GROUPS.some((g) => toneTarget(profile, g)) && (
          <div className="hint">This profile has no tone for any group: it needs references with stems. Rebuild it in the Lab after attaching stems.</div>
        )}
        {intel.toneOn && intel.tone && GROUPS.map((g) => {
          const t = intel.tone!.find((x) => x.g === g);
          if (!t) return null;
          const dev = t.now && t.aim ? t.now.map((v, i) => v - t.aim![i]) : undefined;
          const ids = members(g).map((c) => c.id);
          const moves = ids.filter((id) => t.moves[id] || intel.toneOffsets[id]);
          return (
            <div key={g} className="tone-group">
              <div className="tone-head"><b>{GROUP_LABEL[g]}</b>{t.note && <span className="hint"> · {t.note}</span>}</div>
              {dev && (
                <div className="tone-bands" title="The group's tone now against what it aims for, per octave band (+ is too much)">
                  {dev.map((d, i) => {
                    const tol = Math.max(1, 0.5 * (t.iqr?.[i] ?? 2));
                    const h = Math.min(24, Math.abs(d) * 4);
                    return (
                      <div key={i} className="tone-band">
                        <div className="tone-bar-wrap">
                          <div className={`tone-bar ${Math.abs(d) <= tol ? 'ok' : 'off'}`} style={{ height: h, [d >= 0 ? 'bottom' : 'top']: '50%' } as CSSProperties} />
                        </div>
                        <div className="tone-num">{d > 0 ? '+' : ''}{d.toFixed(1)}</div>
                        <div className="tone-lbl">{TONE_LABELS[i]}</div>
                      </div>
                    );
                  })}
                </div>
              )}
              {moves.length > 0 && (
                <div className="tone-moves">
                  {moves.map((id) => {
                    const c = s.channels.find((x) => x.id === id)!;
                    return (
                      <span key={id} className="tone-move">
                        {c.name}: {mode === 'ride' ? `${fmt(intel.toneOffsets[id] ?? 0, ' dB')}` : fmt(t.moves[id], ' dB')}
                        {mode === 'ride' && t.moves[id] ? <span className="hint"> (→ {fmt(t.moves[id])})</span> : null}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <details className="balance-assign">
        <summary>Which channels count in which group</summary>
        <p className="hint">From the bus each channel feeds (Drums, Electrics, Keys, Vocals), else its name (a bass with no bus). FX returns and speech mics are left out. Change any here.</p>
        <table className="list">
          <tbody>
            {visibleChannels(s).map((c) => {
              const auto = groupOf0(c.name, c.routes ?? [], s);
              return (
                <tr key={c.id}>
                  <td>{c.id.slice(2)} {c.name}</td>
                  <td>
                    <select value={c.intelGroup ?? ''} onChange={(e) => s.updateChannel(c.id, { intelGroup: e.target.value || undefined })}>
                      <option value="">Auto ({auto ? GROUP_LABEL[auto] : 'none'})</option>
                      {GROUPS.map((g) => <option key={g} value={g}>{GROUP_LABEL[g]}</option>)}
                      <option value="none">None (left out)</option>
                    </select>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </details>
    </div>
  );
}

/** what Auto would pick (the bus it feeds, else its name) */
function groupOf0(name: string, routes: string[], s: ReturnType<typeof useConsole.getState>): Group | undefined {
  for (const b of routes) {
    const g = groupFromName(s.buses.find((x) => x.id === b)?.name ?? '');
    if (g) return g;
  }
  return groupFromName(name);
}
