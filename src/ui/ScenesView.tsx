import { useMemo, useState } from 'react';
import { SAFE_PARTS, isSafe, takeSnapshot } from '../core/scenes';
import type { SafePart } from '../core/types';
import { createdBuses } from '../core/buses';
import { newId } from '../core/defaults';
import { stateOnly, useConsole } from '../core/store';
import type { Scene, SceneScope } from '../core/types';
import { ConfirmButton, Toggle } from './controls';
import { nextCue, sceneChanges } from '../core/cues';
import { Pager } from './Pager';

const SCOPE_LABELS: Record<keyof SceneScope, string> = { channels: 'Channels', buses: 'Buses', main: 'Main LR', dcas: 'DCAs', muteGroups: 'Mute groups' };

export function ScenesView() {
  const s = useConsole();
  const scopeKeys: (keyof SceneScope)[] = ['channels', 'buses', 'main', 'dcas', 'muteGroups'];
  const store = () => {
    const id = newId('sc');
    s.update((st) => ({ scenes: [...st.scenes, { id, name: `Scene ${st.scenes.length + 1}`, snapshot: takeSnapshot(st) }], currentScene: id }));
  };
  const move = (i: number, d: number) =>
    s.update((st) => {
      const n = st.scenes.slice();
      const j = i + d;
      if (j < 0 || j >= n.length) return {};
      [n[i], n[j]] = [n[j], n[i]];
      return { scenes: n };
    });

  const [preview, setPreview] = useState<string | null>(null);
  const setScene = (id: string, patch: Partial<Scene>) => s.update((st) => ({ scenes: st.scenes.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
  const standby = nextCue(s);
  const shown = s.scenes.find((x) => x.id === preview) ?? standby;

  return (
    <div className="page grid2">
      <div className="panel">
        <StandbyPanel standby={standby} />
        <div className="panel-title row between">
          <span>Cue list</span>
          <div className="row">
            <button onClick={store}>+ Store new</button>
          </div>
        </div>
        {!s.scenes.length && <p className="hint">No scenes yet.</p>}
        <table className="list">
          <tbody>
            {s.scenes.map((sc, i) => (
              <tr key={sc.id} className={sc.id === s.currentScene ? 'current' : ''}>
                <td className="cue-num">
                  <input value={sc.cue ?? ''} placeholder={String(i + 1)} aria-label="Cue number" onChange={(e) => setScene(sc.id, { cue: e.target.value || undefined })} />
                </td>
                <td>
                  <input value={sc.name} aria-label="Cue name" onChange={(e) => setScene(sc.id, { name: e.target.value })} />
                  <input className="cue-notes" value={sc.notes ?? ''} placeholder="Notes" aria-label="Cue notes" onChange={(e) => setScene(sc.id, { notes: e.target.value || undefined })} />
                </td>
                <td className="scene-fade" title="Fade time when this scene is recalled: faders, sends, pan and gain glide; mutes, routing and plugins switch at the start. 0 = instant.">
                  <input
                    type="number"
                    min={0}
                    max={60}
                    step={0.5}
                    value={(sc.fadeMs ?? 0) / 1000}
                    onChange={(e) => {
                      const sec = Math.max(0, Math.min(60, Number(e.target.value) || 0));
                      s.update((st) => ({ scenes: st.scenes.map((x) => (x.id === sc.id ? { ...x, fadeMs: Math.round(sec * 1000) } : x)) }));
                    }}
                  />
                  <span className="hint">s fade</span>
                </td>
                <td>
                  <button className="go" onClick={() => s.dispatch({ type: 'scene.recall', args: { id: sc.id } })}>Recall</button>
                  <button className={preview === sc.id ? 'on' : ''} title="Show what recalling this cue would change" onClick={() => setPreview(preview === sc.id ? null : sc.id)}>Changes</button>
                  <ConfirmButton
                    ask="Overwrite?"
                    title="Overwrite with the current mix"
                    onConfirm={() => s.update((st) => ({ scenes: st.scenes.map((x) => (x.id === sc.id ? { ...x, snapshot: takeSnapshot(st) } : x)) }))}
                  >
                    Update
                  </ConfirmButton>
                  <button className="icon-btn" onClick={() => move(i, -1)}>↑</button>
                  <button className="icon-btn" onClick={() => move(i, 1)}>↓</button>
                  <ConfirmButton className="icon-btn" title="Delete scene" onConfirm={() => s.update((st) => ({ scenes: st.scenes.filter((x) => x.id !== sc.id) }))}>
                    ✕
                  </ConfirmButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="col">
        {shown && <ChangesPanel scene={shown} isStandby={shown === standby && preview !== shown.id} />}
        <div className="panel">
          <div className="panel-title">Recall scope</div>
          <div className="row wrap">
            {scopeKeys.map((k) => (
              <Toggle key={k} on={s.sceneScope[k]} onClick={() => s.update((st) => ({ sceneScope: { ...st.sceneScope, [k]: !st.sceneScope[k] } }))}>
                {SCOPE_LABELS[k]}
              </Toggle>
            ))}
          </div>
        </div>
        <SafesPanel />
      </div>
    </div>
  );
}

/** LV1-style recall safes: whole strips or parts of them (and single plugin slots, from the
 *  lock on each plugin in the RACK tab). */
function SafesPanel() {
  const s = useConsole();
  const strips = [
    ...s.channels.map((c) => ({ kind: 'channel' as const, id: c.id, name: c.name, color: c.color, all: c.recallSafe, safe: c.safe ?? {}, slots: c.inserts.filter((i) => i.recallSafe).length })),
    ...createdBuses(s).map((b) => ({ kind: 'bus' as const, id: b.id, name: b.name, color: b.color, all: b.recallSafe, safe: b.safe ?? {}, slots: b.inserts.filter((i) => i.recallSafe).length })),
  ];
  const toggle = (st: (typeof strips)[number], part: SafePart | 'all') => {
    if (st.kind === 'channel') {
      s.updateChannel(st.id, (c) => (part === 'all' ? { recallSafe: !c.recallSafe } : { safe: { ...c.safe, [part]: !c.safe?.[part] } }));
    } else {
      s.updateBus(st.id, (b) => (part === 'all' ? { recallSafe: !b.recallSafe } : { safe: { ...b.safe, [part]: !b.safe?.[part] } }));
    }
  };
  const busParts: SafePart[] = ['input', 'fader', 'mute', 'routing', 'groups', 'inserts', 'name'];
  // 16 rows at a time: channels 1-16, 17-32, then buses
  const groups = [strips.filter((x) => x.kind === 'channel').slice(0, 16), strips.filter((x) => x.kind === 'channel').slice(16, 32), strips.filter((x) => x.kind === 'bus')].filter((g) => g.length);
  const labels = ['Ch 1–16', 'Ch 17–32', 'Buses'].filter((_, i) => [strips.filter((x) => x.kind === 'channel').slice(0, 16), strips.filter((x) => x.kind === 'channel').slice(16, 32), strips.filter((x) => x.kind === 'bus')][i].length);
  const [pg, setPg] = useState(0);
  const shown = groups[Math.min(pg, groups.length - 1)] ?? [];
  return (
    <div className="panel safes-panel">
      <div className="panel-title row between">
        <span>Recall safes</span>
        <Pager labels={labels} page={Math.min(pg, groups.length - 1)} onPage={setPg} />
      </div>
      <div className="safes-scroll">
        <table className="safes">
          <thead>
            <tr>
              <th className="sf-name">Strip</th>
              <th title="Everything on this strip">ALL</th>
              {SAFE_PARTS.map((p) => <th key={p.id} title={p.about}>{p.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {shown.map((st) => (
              <tr key={st.id} className={st.all ? 'all-safe' : ''}>
                <td className="sf-name"><span className="dot" style={{ background: st.color }} /> {st.name}</td>
                <td className={'sf-cell all' + (st.all ? ' on' : '')} onClick={() => toggle(st, 'all')}>{st.all ? '●' : ''}</td>
                {SAFE_PARTS.map((p) => {
                  const na = st.kind === 'bus' && !busParts.includes(p.id);
                  const on = !na && isSafe({ recallSafe: st.all, safe: st.safe }, p.id);
                  const partial = p.id === 'inserts' && !on && st.slots > 0;
                  return (
                    <td
                      key={p.id}
                      className={'sf-cell' + (on ? ' on' : '') + (na ? ' na' : '') + (partial ? ' partial' : '')}
                      title={na ? 'Not on buses' : partial ? `${st.slots} plugin slot(s) locked` : `${p.label}: ${p.about}`}
                      onClick={() => !na && !st.all && toggle(st, p.id)}
                    >
                      {on ? '●' : partial ? st.slots : ''}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const cueLabel = (s: { scenes: Scene[] }, sc: Scene) => sc.cue || String(s.scenes.indexOf(sc) + 1);

/** Standby: the cue GO will fire, its notes, and GO / Back. */
function StandbyPanel({ standby }: { standby?: Scene }) {
  const s = useConsole();
  const current = s.scenes.find((x) => x.id === s.currentScene);
  return (
    <div className="standby">
      <div className="standby-now">
        <span className="hint">Current</span> {current ? <b>{cueLabel(s, current)} · {current.name}</b> : <span className="hint">none</span>}
      </div>
      <div className="standby-next">
        <span className="hint">Standby</span>{' '}
        {standby ? (
          <>
            <b>{cueLabel(s, standby)} · {standby.name}</b>
            {standby.fadeMs ? <span className="hint"> · {standby.fadeMs / 1000}s fade</span> : null}
            {standby.notes && <div className="standby-notes">{standby.notes}</div>}
          </>
        ) : (
          <span className="hint">end of the list</span>
        )}
      </div>
      <div className="row">
        <button onClick={() => s.dispatch({ type: 'scene.prev', args: {} })} title="Back to the previous cue">◀ Back</button>
        <button className="go standby-go" disabled={!standby} onClick={() => s.dispatch({ type: 'scene.next', args: {} })} title="Fire the standby cue (assign Scene: go next to a user key or MIDI note for a hardware GO)">
          GO
        </button>
      </div>
    </div>
  );
}

/** What a cue would change if it were recalled now. */
function ChangesPanel({ scene, isStandby }: { scene: Scene; isStandby: boolean }) {
  const s = useConsole();
  // worked out again only when the mix or the cue changes
  const changes = useMemo(() => sceneChanges(stateOnly(useConsole.getState()), scene), [scene, s.channels, s.buses, s.main, s.dcas, s.muteGroups, s.sceneScope]);
  return (
    <div className="panel">
      <div className="panel-title">
        {isStandby ? 'Standby changes' : 'Changes'} · {cueLabel(s, scene)} {scene.name}
      </div>
      {!changes.length && <p className="hint">Recalling it now changes nothing.</p>}
      <ul className="cue-changes">
        {changes.slice(0, 40).map((c) => (
          <li key={c.strip}>
            <b>{c.strip}</b> <span className="hint">{c.what.join(', ')}</span>
          </li>
        ))}
        {changes.length > 40 && <li className="hint">…and {changes.length - 40} more strips</li>}
      </ul>
    </div>
  );
}
