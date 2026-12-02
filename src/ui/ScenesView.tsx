import { useMemo, useState } from 'react';
import { SAFE_PARTS, isSafe, takeSnapshot } from '../core/scenes';
import type { SafePart } from '../core/types';
import { createdBuses } from '../core/buses';
import { newId } from '../core/defaults';
import { stateOnly, useConsole } from '../core/store';
import type { Scene, SceneRecallScope } from '../core/types';
import { ConfirmButton } from './controls';
import { nextCue, sceneChanges } from '../core/cues';
import { visibleChannels } from '../core/channels';
import { UnusedToggle } from './UnusedToggle';
import { Pager } from './Pager';

const PARAM_GROUPS: SafePart[] = ['name', 'input', 'pan', 'routing', 'mute', 'fader', 'sends', 'groups', 'inserts'];
const partLabel = (p: SafePart) => (p === 'input' ? 'Input' : p === 'inserts' ? 'Plugins' : SAFE_PARTS.find((x) => x.id === p)?.label ?? p);

export function ScenesView() {
  const [tab, setTab] = useState<'scenes' | 'safes'>('scenes');
  return (
    <div className="page scenes-page">
      <nav className="scenes-side" aria-label="Scenes pages">
        <button className={tab === 'scenes' ? 'on' : ''} onClick={() => setTab('scenes')}>Scenes</button>
        <button className={tab === 'safes' ? 'on' : ''} onClick={() => setTab('safes')}>Recall safe</button>
      </nav>
      {tab === 'scenes' ? <ScenesTab /> : <SafesPanel />}
    </div>
  );
}

function ScenesTab() {
  const s = useConsole();
  const [sel, setSel] = useState<string | null>(s.currentScene ?? s.scenes[0]?.id ?? null);
  const selected = s.scenes.find((x) => x.id === sel) ?? s.scenes.find((x) => x.id === s.currentScene) ?? s.scenes[0];
  const idx = selected ? s.scenes.indexOf(selected) : -1;
  const setScene = (id: string, patch: Partial<Scene>) => s.update((st) => ({ scenes: st.scenes.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
  const storeNew = () => {
    const id = newId('sc');
    s.update((st) => {
      const at = selected ? st.scenes.findIndex((x) => x.id === selected.id) + 1 : st.scenes.length;
      const scenes = st.scenes.slice();
      scenes.splice(at, 0, { id, name: `Scene ${st.scenes.length + 1}`, snapshot: takeSnapshot(st) });
      return { scenes, currentScene: id };
    });
    setSel(id);
  };
  const copy = () => {
    if (!selected) return;
    const id = newId('sc');
    s.update((st) => {
      const scenes = st.scenes.slice();
      scenes.splice(idx + 1, 0, { ...structuredClone(selected), id, name: `${selected.name} copy`, cue: undefined });
      return { scenes };
    });
    setSel(id);
  };
  const move = (d: number) =>
    selected &&
    s.update((st) => {
      const n = st.scenes.slice();
      const j = idx + d;
      if (j < 0 || j >= n.length) return {};
      [n[idx], n[j]] = [n[j], n[idx]];
      return { scenes: n };
    });
  const standby = nextCue(s);

  return (
    <div className="scenes-main">
      <section className="scenes-list-col">
        <div className="scene-tools">
          <button className="go" title="Store the mix as a new scene, after the selected one" onClick={storeNew}>Store new</button>
          <ConfirmButton ask="Overwrite?" title="Overwrite the selected scene with the mix as it is now" onConfirm={() => selected && setScene(selected.id, { snapshot: takeSnapshot(s) })}>
            Update
          </ConfirmButton>
          <button disabled={!selected} onClick={() => selected && s.dispatch({ type: 'scene.recall', args: { id: selected.id } })}>Recall</button>
          <button disabled={!selected} onClick={copy}>Copy</button>
          <button disabled={idx <= 0} title="Move up" onClick={() => move(-1)}>↑</button>
          <button disabled={idx < 0 || idx >= s.scenes.length - 1} title="Move down" onClick={() => move(1)}>↓</button>
          <ConfirmButton ask="Delete?" title="Delete the selected scene" onConfirm={() => selected && s.update((st) => ({ scenes: st.scenes.filter((x) => x.id !== selected.id) }))}>
            Delete
          </ConfirmButton>
        </div>
        <StandbyPanel standby={standby} />
        <div className="scene-list" role="listbox" aria-label="Scenes">
          {!s.scenes.length && <p className="hint">No scenes yet: set up the mix and press Store new.</p>}
          {s.scenes.map((sc, i) => (
            <div
              key={sc.id}
              role="option"
              aria-selected={sc.id === selected?.id}
              className={'scene-row' + (sc.id === selected?.id ? ' sel' : '') + (sc.id === s.currentScene ? ' current' : '')}
              onClick={() => setSel(sc.id)}
              onDoubleClick={() => s.dispatch({ type: 'scene.recall', args: { id: sc.id } })}
              title="Click to select · double-click to recall"
            >
              <input className="scene-cue" value={sc.cue ?? ''} placeholder={String(i + 1)} aria-label="Cue number" onClick={(e) => e.stopPropagation()} onChange={(e) => setScene(sc.id, { cue: e.target.value || undefined })} />
              {sc.id === selected?.id ? (
                <input className="scene-name" value={sc.name} aria-label="Scene name" onChange={(e) => setScene(sc.id, { name: e.target.value })} />
              ) : (
                <span className="scene-name">{sc.name}</span>
              )}
              {sc.fadeMs ? <span className="scene-fade-tag">{sc.fadeMs / 1000}s</span> : null}
              {sc.scope && (sc.scope.off?.length || sc.scope.skip?.length || sc.scope.pluginsOff?.length) ? <span className="scene-scope-tag" title="This scene recalls only part of the console">scope</span> : null}
            </div>
          ))}
        </div>
      </section>
      {selected ? (
        <section className="scenes-detail">
          <ScopePanel scene={selected} />
          <div className="scene-bottom">
            <div className="panel scene-notes">
              <div className="panel-title row between">
                <span>Notes</span>
                <label className="hint scene-fade-edit" title="Fade time when this scene is recalled: faders, sends, pan and gain glide; mutes, routing and plugins switch at the start. 0 = instant.">
                  Fade
                  <input type="number" min={0} max={60} step={0.5} value={(selected.fadeMs ?? 0) / 1000} onChange={(e) => setScene(selected.id, { fadeMs: Math.round(Math.max(0, Math.min(60, Number(e.target.value) || 0)) * 1000) })} />
                  s
                </label>
              </div>
              <textarea value={selected.notes ?? ''} placeholder="What happens at this scene (shown on standby)" onChange={(e) => setScene(selected.id, { notes: e.target.value || undefined })} />
              <label className="row scene-lc" title="Recalling this scene starts line check (Setup › Line check): each channel sets its gain as its source is checked. Recalling another scene stops it.">
                <input type="checkbox" checked={!!selected.lineCheck} onChange={(e) => setScene(selected.id, { lineCheck: e.target.checked || undefined })} />
                Starts line check
              </label>
            </div>
            <ChangesPanel scene={selected} isStandby={false} />
          </div>
        </section>
      ) : (
        <section className="scenes-detail empty"><p className="hint">Store a scene to set its scope and notes.</p></section>
      )}
    </div>
  );
}

/** LV1-style scope for one scene: which parameters and which strips it recalls. Lit = recalled. */
function ScopePanel({ scene }: { scene: Scene }) {
  const s = useConsole();
  const sc = scene.scope ?? {};
  const set = (next: SceneRecallScope) => s.update((st) => ({ scenes: st.scenes.map((x) => (x.id === scene.id ? { ...x, scope: next } : x)) }));
  const toggleIn = <T,>(list: T[] | undefined, v: T) => (list?.includes(v) ? list.filter((x) => x !== v) : [...(list ?? []), v]);
  const setMany = (keys: string[], on: boolean) => set({ ...sc, skip: on ? (sc.skip ?? []).filter((k) => !keys.includes(k)) : [...new Set([...(sc.skip ?? []), ...keys])] });
  const allOn = !sc.off?.length && !sc.skip?.length && !sc.pluginsOff?.length;
  const buses = createdBuses(s);
  const strips: { label: string; keys: { key: string; text: string; title: string }[] }[] = [
    { label: 'Channels', keys: visibleChannels(s).map((c) => ({ key: c.id, text: c.id.replace(/^ch/, ''), title: c.name })) },
    { label: 'Buses', keys: buses.map((b) => ({ key: b.id, text: b.id.replace('bus', ''), title: b.name })) },
    { label: 'DCAs', keys: s.dcas.map((d, i) => ({ key: d.id, text: String(i + 1), title: d.name })) },
    { label: 'Main', keys: [{ key: 'main', text: 'LR', title: 'Main LR' }, { key: 'mutes', text: 'M', title: 'Mute groups (on / off)' }] },
  ];
  const globalOff = (Object.keys(s.sceneScope) as (keyof typeof s.sceneScope)[]).filter((k) => !s.sceneScope[k]);
  return (
    <div className="panel scope-panel">
      <div className="panel-title row between">
        <span>Scope · {scene.name}</span>
        <UnusedToggle />
        <button className={'scope-btn all' + (allOn ? ' on' : '')} title="Recall everything / nothing" onClick={() => set(allOn ? { off: [...PARAM_GROUPS], skip: strips.flatMap((g) => g.keys.map((k) => k.key)), pluginsOff: [0, 1, 2, 3, 4, 5, 6, 7] } : {})}>
          ALL
        </button>
      </div>
      {globalOff.length > 0 && (
        <p className="hint scope-legacy">
          This show's old scope switch leaves out every {globalOff.join(', ')} in all scenes.{' '}
          <button onClick={() => s.update(() => ({ sceneScope: { channels: true, buses: true, main: true, dcas: true, muteGroups: true } }))}>Use each scene's scope only</button>
        </p>
      )}
      <div className="scope-params">
        <div className="scope-group">
          {PARAM_GROUPS.map((p) => (
            <button key={p} className={'scope-btn' + (!sc.off?.includes(p) ? ' on' : '')} title={SAFE_PARTS.find((x) => x.id === p)?.about} onClick={() => set({ ...sc, off: toggleIn(sc.off, p) })}>
              {partLabel(p)}
            </button>
          ))}
        </div>
        <div className="scope-group plugins">
          {Array.from({ length: 8 }, (_, i) => (
            <button key={i} className={'scope-btn' + (!sc.pluginsOff?.includes(i) && !sc.off?.includes('inserts') ? ' on' : '')} disabled={sc.off?.includes('inserts')} title={`Plugin slot ${i + 1}: off = whatever is in that slot now stays`} onClick={() => set({ ...sc, pluginsOff: toggleIn(sc.pluginsOff, i) })}>
              Plugin {i + 1}
            </button>
          ))}
        </div>
      </div>
      <div className="scope-strips">
        {strips.filter((g) => g.keys.length).map((g) => {
          const on = g.keys.filter((k) => !sc.skip?.includes(k.key)).length;
          return (
            <div key={g.label} className={'scope-strip-group sg-' + g.label.toLowerCase()}>
              <button className="scope-label" title={`All ${g.label.toLowerCase()} in / out`} onClick={() => setMany(g.keys.map((k) => k.key), on < g.keys.length)}>
                {g.label}
              </button>
              <div className="scope-cells">
                {g.keys.map((k) => (
                  <button key={k.key} className={'scope-btn cell' + (!sc.skip?.includes(k.key) ? ' on' : '')} title={k.title} onClick={() => set({ ...sc, skip: toggleIn(sc.skip, k.key) })}>
                    {k.text}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** LV1-style recall safes: whole strips or parts of them (and single plugin slots, from the
 *  lock on each plugin in the RACK tab). */
function SafesPanel() {
  const s = useConsole();
  const strips = [
    ...visibleChannels(s).map((c) => ({ kind: 'channel' as const, id: c.id, name: c.name, color: c.color, all: c.recallSafe, safe: c.safe ?? {}, slots: c.inserts.filter((i) => i.recallSafe).length })),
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
  // 16 rows at a time: channels 1-16, 17-32, 33-48, 49-64, then buses
  const chans = strips.filter((x) => x.kind === 'channel');
  const pages: { label: string; rows: typeof strips }[] = [];
  for (let i = 0; i < chans.length; i += 16) {
    const rows = chans.slice(i, i + 16);
    pages.push({ label: `Ch ${rows[0].id.replace(/^ch/, '')}–${rows[rows.length - 1].id.replace(/^ch/, '')}`, rows });
  }
  const busRows = strips.filter((x) => x.kind === 'bus');
  if (busRows.length) pages.push({ label: 'Buses', rows: busRows });
  const groups = pages.map((p) => p.rows);
  const labels = pages.map((p) => p.label);
  const [pg, setPg] = useState(0);
  const shown = groups[Math.min(pg, groups.length - 1)] ?? [];
  return (
    <div className="panel safes-panel">
      <div className="panel-title row between">
        <span>Recall safes</span>
        <UnusedToggle />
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
