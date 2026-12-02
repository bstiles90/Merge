import { useEffect, useRef, useState } from 'react';
import { eventToHotkey, installHotkeys } from '../control/hotkeys';
import '../control/surface/surfaces'; // control surfaces start with the console
import { defaultState } from '../core/defaults';
import { anySolo, soloInPlace } from '../core/mix';
import { parseShow, serializeShow, stateOnly, useConsole } from '../core/store';
import { importLogic } from '../core/logicImport';
import { MixView } from './MixView';
import { IOView } from './IOView';
import { ScenesView } from './ScenesView';
import { SetupView } from './SetupView';
import { fmtTime, TimelineView } from './TimelineView';
import { services } from '../core/services';
import { bootEngine, useEngine } from './useEngine';
import { useShallow } from 'zustand/react/shallow';
import type { InsertSlot } from '../core/types';
import { setSlotOffline } from '../core/pluginOff';
import { SoakChip, SoakDialog } from './SoakPanel';
import { canRedo, canUndo, installHistory, onHistoryChange, redo, undo } from '../core/history';
import { relinkMedia, saveDiagnostics, sendNative, startEmbedded, useNative, type NativePerf, noteUserDeviceChange } from '../native/bridge';
import { EMBEDDED } from '../native/embedded';
import { MultitrackImport } from './MultitrackImport';
import { IntelligenceView } from './IntelligenceView';
import { toggleNative } from './NativePanel';
import { Splash } from './Splash';
import { describeThroughput, throughLatency } from '../core/latency';
import { useLineCheck } from '../native/lineCheckRun';
import { chipState, perfBadReason, perfHoldMs } from './perfChip';

type Tab = 'mix' | 'timeline' | 'scenes' | 'setup' | 'io' | 'intel';
const TABS: [Tab, string][] = [
  ['mix', 'Mix'],
  ['timeline', 'Record / Timeline'],
  ['scenes', 'Scenes'],
  ['setup', 'Setup'],
  ['io', 'I/O'],
  // Merge Intelligence Beta only
  ...(__MERGE_INTELLIGENCE__ ? ([['intel', 'Intelligence']] as [Tab, string][]) : []),
];

const TAB_HINTS: Partial<Record<Tab, string>> = { setup: 'Fader pages (layers), user keys, mute groups, DCAs, metering', io: 'Channel names, inputs and routing; buses; output patch; devices, plugins, MIDI' };

/** Workspaces share one show and engine; each shows the pages for that job. */
type Workspace = 'live' | 'record';
const WORKSPACES: { id: Workspace; label: string; tabs: Tab[]; ready: boolean; about: string }[] = [
  { id: 'live', label: 'Live', tabs: ['mix', 'scenes', 'setup', 'io', ...(__MERGE_INTELLIGENCE__ ? (['intel'] as Tab[]) : [])], ready: true, about: 'Mix the service: faders, scenes, I/O and routing' },
  { id: 'record', label: 'Record', tabs: ['timeline', 'io'], ready: true, about: 'Record and play back: timeline, transport' },
];

function usePerfChip(perf: NativePerf | undefined) {
  const [lastBad, setLastBad] = useState<{ atMs: number; reason: string }>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const trackReport = (report: NativePerf | undefined) => {
      if (!report) {
        clearTimeout(timer);
        setLastBad(undefined);
        return;
      }
      const reason = perfBadReason(report);
      if (!reason) return;
      clearTimeout(timer);
      setLastBad({ atMs: performance.now(), reason });
      timer = setTimeout(() => setLastBad(undefined), perfHoldMs);
    };
    trackReport(useNative.getState().perf);
    const unsubscribe = useNative.subscribe((st, prev) => {
      if (st.perf !== prev.perf) trackReport(st.perf);
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, []);
  // re-check every second: a report that stops coming is itself the alarm (engine stuck)
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return chipState(perf, performance.now(), lastBad?.atMs, lastBad?.reason);
}

/** "ch3" / "bus2" / "main" → the strip's name in the show. */
function stripName(id: string) {
  const st = useConsole.getState();
  if (id === 'main') return 'Main LR';
  return st.channels.find((c) => c.id === id)?.name || st.buses.find((b) => b.id === id)?.name || id;
}

/** Engine status and DSP chip with a quick audio menu. */
function EngineMenu({ onAudioSettings }: { onAudioSettings: () => void }) {
  const native = useNative(useShallow((st) => ({ status: st.status, url: st.url, device: st.device, perf: st.perf })));
  const mainDelayMs = useConsole((s) => s.main.delayMs);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('keydown', close);
    };
  }, [open]);
  const d = native.device;
  const on = native.status === 'connected';
  const chip = usePerfChip(on ? native.perf : undefined);
  const rates = d?.sampleRates?.length ? d.sampleRates : d ? [d.sampleRate] : [];
  const fmtRate = (r: number) => (r % 1000 ? `${(r / 1000).toFixed(1)}k` : `${r / 1000}k`);
  const set = (patch: object) => {
    noteUserDeviceChange(); // the open show remembers the device the engineer chose
    sendNative({ type: 'device.set', deviceType: d?.deviceType, ...patch });
  };
  return (
    <div className="engine-wrap" ref={ref}>
      {EMBEDDED ? (
        // one chip: engine state + sample rate | DSP load (both open the same menu)
        <button
          className={'engine-chip' + (on ? '' : ' offline') + (open ? ' open' : '')}
          data-level={chip?.level}
          onClick={() => setOpen(!open)}
          title={chip?.title ?? 'Audio engine: sample rate, buffer, device, performance'}
          aria-haspopup="menu"
          aria-expanded={open}
        >
          <span className="ec-rate">
            <i className="eng-dot" />
            {on ? (d ? fmtRate(d.sampleRate) : 'ON') : 'Starting…'}
          </span>
          {chip && <span className="ec-dsp">{chip.text}</span>}
        </button>
      ) : (
        <>
          <button className="engine-on native" onClick={toggleNative} title={`Native engine at ${native.url} — click to disconnect`}>
            ● NATIVE {d ? `${d.sampleRate / 1000}k` : ''}
          </button>
          {chip && (
            <button type="button" className={'perf-chip' + (open ? ' open' : '')} data-level={chip.level} title={chip.title ?? 'Audio performance'} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
              {chip.text}
            </button>
          )}
        </>
      )}
      {open && (
        <div className="show-menu engine-menu" role="menu">
          <div className="ws-menu-title">Audio engine</div>
          {!d || d.virtual ? (
            <div className="show-menu-info"><span className="hint">No audio device open.</span></div>
          ) : (
            <>
              <div className="show-menu-info">
                <div><b>{d.outputDevice || d.inputDevice || d.deviceType}</b></div>
                {d.inputDevice && d.inputDevice !== d.outputDevice && <div className="hint">In: {d.inputDevice}</div>}
              </div>
              <div className="menu-label">Sample rate</div>
              <div className="rate-row">
                {[44100, 48000, 96000].map((r) => {
                  const ok = rates.includes(r);
                  return (
                    <button
                      key={r}
                      className={'rate-btn' + (d.sampleRate === r ? ' on' : '')}
                      disabled={!ok}
                      title={ok ? `Run at ${fmtRate(r)}Hz (audio stops for a moment while the device restarts)` : `${d.outputDevice || 'This device'} doesn't offer ${fmtRate(r)}Hz`}
                      onClick={() => d.sampleRate !== r && set({ sampleRate: r })}
                    >
                      {fmtRate(r)}
                    </button>
                  );
                })}
              </div>
              <div className="menu-label">Buffer</div>
              <select className="buffer-select" value={d.bufferSize} onChange={(e) => set({ bufferSize: Number(e.target.value) })}>
                {(d.bufferSizes?.length ? d.bufferSizes : [d.bufferSize]).map((b) => (
                  <option key={b} value={b}>
                    {b} samples ({((b / d.sampleRate) * 1000).toFixed(1)} ms)
                  </option>
                ))}
              </select>
              <div className="hint engine-note">Changing these restarts the audio device for a moment: do it before the service, not during.</div>
            </>
          )}
          {native.perf && (
            <div className="show-menu-info" title="Measured every second. Load: time the engine needs for each audio block, against the time it has (over 100% = a dropout). Disk: tracks whose audio wasn't read from disk in time.">
              <div className="menu-label">Performance (last second)</div>
              <div>
                {native.perf.threads ? `${native.perf.threads} core${native.perf.threads === 1 ? '' : 's'}${native.perf.stalledOff ? ' (one core after a plugin stall, until the device restarts)' : ''} · ` : ''}Load {Math.round(native.perf.load * 100)}% · peak <b style={native.perf.peak > 1 ? { color: 'var(--mute, #e5484d)' } : undefined}>{Math.round(native.perf.peak * 100)}%</b>
              </div>
              <div className={native.perf.late || native.perf.disk || native.perf.xruns ? '' : 'hint'}>
                Dropouts: {native.perf.late} late · {native.perf.disk} disk · {native.perf.xruns} device
              </div>
              {native.perf.pdc !== undefined && native.device && (() => {
                const sr = native.device.sampleRate || 48000, over = !!native.perf.pdcCap && native.perf.pdc > native.perf.pdcCap;
                return (
                  <div title="Plugin delay compensation: every path is delayed to line up with the slowest plugin chain. Over the limit, paths through the slowest plugins are out of time.">
                    <div className="menu-label" style={{ marginTop: 6 }}>
                      Delay compensation: <b style={over ? { color: 'var(--mute, #e5484d)' } : undefined}>{Math.round((1000 * native.perf.pdc) / sr)} ms</b>
                      {over ? ` — over the ${Math.round((1000 * (native.perf.pdcCap ?? 0)) / sr)} ms limit: paths out of time` : ''}
                    </div>
                    {(() => {
                      const t = throughLatency(native.device.latencyMs, native.perf.pdc, sr, mainDelayMs);
                      return t ? <div title="Input to Main LR out: the audio delay to set in the video switcher (confirm once with a clap or sync test)">Through Merge: <b>{describeThroughput(t)}</b></div> : null;
                    })()}
                    {!!native.perf.latent?.length && (
                      <div className="hint">{native.perf.latent.map(([name, strip, n]) => `${name} (${stripName(strip)}) ${Math.round((1000 * n) / sr)} ms`).join(' · ')}</div>
                    )}
                  </div>
                );
              })()}
              {!!native.perf.path?.strips?.length && (
                <div title="The heaviest chain that has to run in order: a channel, the buses it feeds, Main LR. More cores can't make a block faster than this chain: over 100% means no number of cores is enough.">
                  <div className="menu-label" style={{ marginTop: 6 }}>
                    Critical path: <b style={native.perf.path.share > 0.9 ? { color: 'var(--mute, #e5484d)' } : undefined}>{Math.round(native.perf.path.share * 100)}%</b> of one core
                  </div>
                  <div className="hint">{native.perf.path.strips.map(([id, share]) => `${stripName(id)} ${Math.round(share * 100)}%`).join(' → ')}</div>
                </div>
              )}
              {!!native.perf.top?.length && (
                <>
                  <div className="menu-label" style={{ marginTop: 6 }}>Heaviest plugins (one core = 100%)</div>
                  {native.perf.top.map(([name, strip, share], i) => (
                    <div key={i} style={{ display: 'flex', gap: 8, justifyContent: 'space-between' }}>
                      <span>{name} <span className="hint">· {stripName(strip)}</span></span>
                      <span>{Math.round(share * 100)}%</span>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
          <button className="menu-item" onClick={() => { setOpen(false); onAudioSettings(); }}>Audio settings…</button>
        </div>
      )}
    </div>
  );
}

/** The wordmark is the workspace switcher: MERGE | LIVE ▾ (click the workspace name to change it). */
function WorkspaceSwitcher({ current, onChoose }: { current: Workspace; onChoose: (w: (typeof WORKSPACES)[number]) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const ws = WORKSPACES.find((w) => w.id === current)!;
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className="brand" ref={ref}>
      <span className="brand-word">MERGE</span>
      <span className="brand-sep" />
      <button className={'brand-ws' + (open ? ' open' : '')} aria-haspopup="menu" aria-expanded={open} title="Change workspace" onClick={() => setOpen(!open)}>
        {ws.label.toUpperCase()}
        <span className="brand-caret">▾</span>
      </button>
      {open && (
        <div className="ws-menu" role="menu">
          <div className="ws-menu-title">Workspace</div>
          {WORKSPACES.map((w) => (
            <button
              key={w.id}
              role="menuitemradio"
              aria-checked={w.id === current}
              className={'ws-item' + (w.id === current ? ' on' : '')}
              disabled={!w.ready}
              onClick={() => {
                onChoose(w);
                setOpen(false);
              }}
            >
              <span className="ws-item-name">{w.label.toUpperCase()}</span>
              <span className="ws-item-about">{w.about}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
/** Shown in every workspace while any channel plays back its recording instead of its live input. */
function VirtualSoundcheckChip() {
  const n = useConsole((s) => s.channels.filter((c) => c.inputMode === 'playback').length);
  const update = useConsole((s) => s.update);
  if (!n) return null;
  return (
    <button
      className="vsc-chip"
      title={`${n} channel${n === 1 ? '' : 's'} playing back recordings instead of live inputs. Click to go back to live inputs.`}
      onClick={() => update((s) => ({ channels: s.channels.map((c) => (c.inputMode === 'playback' ? { ...c, inputMode: 'live' } : c)) }))}
    >
      ▶ VIRTUAL SOUNDCHECK · {n}
    </button>
  );
}

/** While line check runs: how many channels are set. */
function LineCheckChip() {
  const lc = useLineCheck();
  const total = useConsole((s) => s.channels.filter((c) => (c.source.kind === 'input' || c.inputMode === 'playback') && c.lineCheckTargetDb !== undefined).length);
  if (!lc.mode) return null;
  return (
    <div className="load-chip lc-chip" title={lc.mode === 'check' ? 'Line check: each channel sets its gain as its source is checked (Setup › Line check)' : 'Learning line-check targets (Setup › Line check)'}>
      <span className="load-text">{lc.mode === 'check' ? `LINE CHECK ${lc.doneCount}/${total}` : 'LEARNING TARGETS'}</span>
    </div>
  );
}

/** While a show's plugins load (one at a time): how far along, and which one. */
function PluginLoadChip() {
  const load = useNative((n) => n.pluginLoad);
  const strip = useConsole((s) => {
    const id = load?.strip;
    if (!id) return '';
    if (id === 'main') return 'Main LR';
    return (id.startsWith('bus') ? s.buses : s.channels).find((x) => x.id === id)?.name ?? id;
  });
  if (!load) return null;
  return (
    <div className="load-chip" title={`Loading plugins one at a time: ${load.name} on ${strip}`}>
      <span className="load-bar" style={{ width: `${(100 * load.done) / Math.max(1, load.total)}%` }} />
      <span className="load-text">PLUGINS {load.done + 1}/{load.total} · {load.name} · {strip}</span>
    </div>
  );
}

const loadWorkspace = (): Workspace => {
  try {
    const v = localStorage.getItem('merge.workspace');
    return v === 'record' ? 'record' : 'live';
  } catch {
    return 'live';
  }
};

function TransportMini() {
  const t = useConsole((s) => s.transport);
  const dispatch = useConsole((s) => s.dispatch);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      if (ref.current) ref.current.textContent = fmtTime(services.playhead());
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div className="transport-mini">
      <span ref={ref} className="tl-time">00:00.00</span>
      <button className={t.playing && !t.recording ? 'on' : ''} onClick={() => dispatch({ type: 'transport.toggle', args: {} })} title="Space">
        {t.playing ? '■' : '▶'}
      </button>
      <button className={'rec-btn' + (t.recording ? ' on' : '')} onClick={() => dispatch({ type: 'transport.record', args: {} })}>●</button>
    </div>
  );
}

export function App() {
  const [workspace, setWorkspace] = useState<Workspace>(loadWorkspace);
  const ws = WORKSPACES.find((w) => w.id === workspace)!;
  const [tab, setTab] = useState<Tab>(() => ws.tabs[0]);
  const chooseWorkspace = (w: (typeof WORKSPACES)[number]) => {
    if (!w.ready) return;
    setWorkspace(w.id);
    if (!w.tabs.includes(tab)) setTab(w.tabs[0]);
    try {
      localStorage.setItem('merge.workspace', w.id);
    } catch {
      /* storage unavailable */
    }
  };
  const engine = useEngine();
  // not st.inserts: plugin updates must not redraw the whole console
  const native = useNative(useShallow((st) => ({ status: st.status, notice: st.notice, crashed: st.crashed, stalled: st.stalled, missingMedia: st.missingMedia, missingPlugins: st.missingPlugins, showPath: st.showPath, error: st.error })));
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState('');
  const s = useConsole();
  const fileRef = useRef<HTMLInputElement>(null);
  const logicRef = useRef<HTMLInputElement>(null);
  const scene = s.scenes.find((x) => x.id === s.currentScene);

  useEffect(() => installHotkeys(), []);
  useEffect(() => installHistory(), []);
  const [, histTick] = useState(0);
  useEffect(() => { const off = onHistoryChange(() => histTick((n) => n + 1)); return () => { off(); }; }, []);
  useEffect(() => startEmbedded(), []);

  const start = async () => {
    setStarting(true);
    setErr('');
    try {
      await bootEngine();
    } catch (e) {
      setErr(String(e));
    } finally {
      setStarting(false);
    }
  };

  const [confirmNew, setConfirmNew] = useState(false);
  const [showOpen, setShowOpen] = useState(false);
  const [backupsOpen, setBackupsOpen] = useState(false);
  const [soakOpen, setSoakOpen] = useState(false);
  const showRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showOpen) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !showRef.current?.contains(e.target as Node)) {
        setShowOpen(false);
        setConfirmNew(false);
      }
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('keydown', close);
    };
  }, [showOpen]);
  useEffect(() => {
    if (!confirmNew) return;
    const t = setTimeout(() => setConfirmNew(false), 3000);
    return () => clearTimeout(t);
  }, [confirmNew]);
  useEffect(() => {
    if (!native.notice) return;
    const t = setTimeout(() => useNative.setState({ notice: undefined }), 4000);
    return () => clearTimeout(t);
  }, [native.notice]);

  const save = (as = false) => {
    if (EMBEDDED) {
      const text = serializeShow(stateOnly(useConsole.getState()));
      const path = useNative.getState().showPath;
      // Save writes straight to the show's file; the first save (or Save As) asks where
      sendNative(path && !as ? { type: 'show.save', path, text } : { type: 'show.saveAs', name: s.showName, text });
      return;
    }
    const blob = new Blob([serializeShow(stateOnly(useConsole.getState()))], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${s.showName.replace(/[^\w-]+/g, '_') || 'show'}.merge.json`;
    a.click();
  };

  return (
    <div className="app">
      {s.locked && <LockScreen />}
      <Splash />
      <header className="topbar">
        <div className="tb-left">
          <WorkspaceSwitcher current={workspace} onChoose={chooseWorkspace} />
          {/* plugin loading: in the left group's spare room, so it never pushes the right-hand menus */}
          <PluginLoadChip />
          <LineCheckChip />
        </div>
        <nav className="tabs" aria-label="View">
          {ws.tabs.map((id) => [id, TABS.find((t) => t[0] === id)![1]] as const).map(([id, label]) => (
            <button key={id} className={'tab' + (tab === id ? ' on' : '')} onClick={() => setTab(id)} title={TAB_HINTS[id]}>
              {label}
            </button>
          ))}
        </nav>
        <div className="tb-right">
        {anySolo(s) && (
          <button className="solo-flash" onClick={() => s.dispatch({ type: 'solo.clear', args: {} })} title={soloInPlace(s) ? 'Solo (virtual soundcheck): only the soloed strips and their buses play in the mix. Click to clear.' : 'A channel or bus is soloed — the monitor is on the cue/PFL bus. Click to clear.'}>
            SOLO
          </button>
        )}
        <SoakChip onOpen={() => setSoakOpen(true)} />
        {s.safeMode && (
          <button className="emergency-chip" onClick={() => s.dispatch({ type: 'plugins.safeMode', args: {} })} title="Safe mode: no plugins are loaded (the show keeps them and their settings). Click to load them again.">
            SAFE MODE
          </button>
        )}
        {s.pluginsBypassed && !s.safeMode && (
          <button className="emergency-chip" onClick={() => s.dispatch({ type: 'plugins.bypassAll', args: {} })} title="Every plugin is bypassed. Click to put them back as they were.">
            PLUGINS BYPASSED
          </button>
        )}
        {/* Record: transport and timecode (Live shows the scene in the show chip) */}
        {workspace !== 'live' && <TransportMini />}
        <VirtualSoundcheckChip />
        <div className="show-chip-wrap" ref={showRef}>
          <button className={'show-chip' + (showOpen ? ' open' : '')} onClick={() => setShowOpen(!showOpen)} title={native.showPath ?? 'Show: name, save, open, new'} aria-haspopup="menu" aria-expanded={showOpen}>
            <span className="show-chip-text">
              <span className="show-chip-name">{s.showName || 'Untitled show'}</span>
              <span className="show-chip-sub">Scene · {scene?.name ?? 'none'}</span>
            </span>
            <span className="brand-caret">▾</span>
          </button>
          {showOpen && (
            <div className="show-menu" role="menu">
              <div className="ws-menu-title">Show</div>
              <input className="show-name-edit" value={s.showName} onChange={(e) => s.update(() => ({ showName: e.target.value }))} aria-label="Show name" placeholder="Show name" />
              <div className="show-menu-info">
                <span className="hint">Scene</span> <b>{scene?.name ?? 'none'}</b>
                {native.showPath && <div className="hint show-path">{native.showPath}</div>}
                <div className="hint">Merge {__MERGE_VERSION__}</div>
              </div>
              <button className="menu-item" title={native.showPath ? `Save to ${native.showPath}` : 'Choose where to save the show'} onClick={() => { save(); setShowOpen(false); }}>Save show</button>
              {EMBEDDED && <button className="menu-item" onClick={() => { save(true); setShowOpen(false); }}>Save show as…</button>}
              {EMBEDDED && <button className="menu-item" title="Merge keeps a copy of the show every 5 minutes for a week" onClick={() => { setShowOpen(false); setBackupsOpen(true); sendNative({ type: 'show.backups.list' }); }}>Restore a backup…</button>}
              <button className="menu-item" onClick={() => { setShowOpen(false); EMBEDDED ? sendNative({ type: 'show.open' }) : fileRef.current?.click(); }}>{EMBEDDED ? 'Open show…' : 'Load show…'}</button>
              <button className="menu-item" title="Make a show from a Logic Pro project (replaces the current show)" onClick={() => { setShowOpen(false); EMBEDDED ? sendNative({ type: 'logic.open' }) : logicRef.current?.click(); }}>Import Logic project…</button>
              <div className="row">
                <button className="menu-item" disabled={!canUndo()} title="Undo the last change to the mix (⌘Z)" onClick={() => undo()}>↶ Undo</button>
                <button className="menu-item" disabled={!canRedo()} title="Redo (⇧⌘Z)" onClick={() => redo()}>↷ Redo</button>
              </div>
              <div className="ws-menu-title">Emergency</div>
              <button className="menu-item" role="menuitemcheckbox" aria-checked={!!s.pluginsBypassed} title="Bypass every plugin at once (each plugin's own bypass is kept, and comes back when you turn this off). Assignable to a user key." onClick={() => s.dispatch({ type: 'plugins.bypassAll', args: {} })}>
                {s.pluginsBypassed ? '✓ ' : ''}Bypass all plugins
              </button>
              <button className="menu-item" role="menuitemcheckbox" aria-checked={!!s.safeMode} title="Unload every plugin (the show keeps them and their settings). Use it when a plugin is crashing or hanging Merge. Assignable to a user key." onClick={() => s.dispatch({ type: 'plugins.safeMode', args: {} })}>
                {s.safeMode ? '✓ ' : ''}Safe mode (no plugins)
              </button>
              <button className="menu-item" title="Lock the console: the screen, keys, MIDI and surfaces do nothing until you hold Unlock (or press a user key set to Lock / unlock)" onClick={() => { setShowOpen(false); s.dispatch({ type: 'console.lock', args: {} }); }}>
                Lock console
              </button>
              <div className="ws-menu-title">File</div>
              {EMBEDDED && <button className="menu-item" title="Record a long real-world run (DSP load, dropouts, memory, stalls, device interruptions) and get a pass/fail report" onClick={() => { setShowOpen(false); setSoakOpen(true); }}>Soak test…</button>}
              {EMBEDDED && <button className="menu-item" title="One zip with the logs, crash notes, computer and audio setup, plugin list and this show (no audio), to send when something goes wrong" onClick={() => { setShowOpen(false); saveDiagnostics(); }}>Save diagnostics…</button>}
              <button
                className={'menu-item' + (confirmNew ? ' danger' : '')}
                title="Start from the default show (unsaved changes are lost)"
                onClick={() => {
                  if (!confirmNew) return setConfirmNew(true);
                  setConfirmNew(false);
                  setShowOpen(false);
                  s.loadShow(defaultState());
                  useNative.setState({ showPath: undefined });
                }}
              >
                {confirmNew ? 'Click again to start a new show' : 'New show'}
              </button>
            </div>
          )}
        </div>
        {EMBEDDED || native.status === 'connected' ? (
          <EngineMenu onAudioSettings={() => setTab('io')} />
        ) : (
          <>
            {engine ? (
              <span className="engine-on" title={`${engine.ctx.sampleRate} Hz`}>● BROWSER ENGINE</span>
            ) : (
              <button className="engine-start" onClick={start} disabled={starting}>
                {starting ? 'Starting…' : 'Start audio'}
              </button>
            )}
            <button onClick={toggleNative} title="Connect to Merge Engine (native audio + VST3/AU hosting)">
              {native.status === 'connecting' ? 'Connecting…' : 'Connect engine'}
            </button>
          </>
        )}
        <input
          ref={logicRef}
          type="file"
          style={{ display: 'none' }}
          onChange={async (e) => {
            // browser: pick the ProjectData file inside the .logicx package (Alternatives/000)
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            try {
              useNative.setState({ showPath: undefined, notice: importLogic(new Uint8Array(await f.arrayBuffer()), f.name === 'ProjectData' ? 'Logic import' : f.name) });
            } catch (er) {
              useNative.setState({ notice: `Could not import: ${er}` });
            }
          }}
        />
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            try {
              s.loadShow(parseShow(await f.text()));
            } catch (er) {
              useNative.setState({ notice: `Could not load show: ${er}` });
            }
          }}
        />
      </div>
      </header>
      {err && <div className="error-bar">Audio engine failed to start: {err}</div>}
      {native.notice && <div className="notice-bar">{native.notice}</div>}
      <MultitrackImport />
      {backupsOpen && <BackupsDialog onClose={() => setBackupsOpen(false)} />}
      {soakOpen && <SoakDialog onClose={() => setSoakOpen(false)} />}
      {native.missingMedia && (
        <div className="error-bar">
          {native.missingMedia.length} audio file{native.missingMedia.length > 1 ? 's' : ''} in this show could not be found ({native.missingMedia.slice(0, 3).map((f) => f.split(/[\\/]/).pop()).join(', ')}{native.missingMedia.length > 3 ? '…' : ''}).
          <button onClick={() => relinkMedia()} title="Choose the folder the audio is in now: Merge finds the files by name (in its subfolders too)">Find them…</button>
          <button onClick={() => useNative.setState({ missingMedia: undefined })}>Dismiss</button>
        </div>
      )}
      {native.missingPlugins && (
        <div className="error-bar">
          Not on this computer (or not scanned yet): {native.missingPlugins}. Those slots pass audio through untouched and keep their settings.
          <button onClick={() => useNative.setState({ missingPlugins: undefined })}>Dismiss</button>
        </div>
      )}
      {native.stalled && (
        <div className="error-bar crash-bar">
          {native.stalled.plugin} on {native.stalled.strip} stalled the mixer.
          <button
            title="Switch this plugin off (kept in the show with its settings; turn it back on from its slot)"
            onClick={() => {
              const id = native.stalled!.slotId;
              s.update((st) => setSlotOffline(st, id, true).state);
              useNative.setState({ stalled: undefined, notice: `${native.stalled!.plugin} switched off. Its slot keeps its settings: turn it back on when you're ready.` });
            }}
          >
            Switch it off
          </button>
          <button onClick={() => useNative.setState({ stalled: undefined })}>Dismiss</button>
        </div>
      )}
      {native.crashed && (
        <div className="error-bar crash-bar">
          Merge closed unexpectedly last time (usually a plugin).
          <button onClick={() => {
            const off = (l: InsertSlot[]) => l.map((i) => ({ ...i, bypass: true }));
            s.update((st) => ({ channels: st.channels.map((c) => ({ ...c, inserts: off(c.inserts) })), buses: st.buses.map((b) => ({ ...b, inserts: off(b.inserts) })), main: { ...st.main, inserts: off(st.main.inserts) } }));
            useNative.setState({ crashed: false, notice: 'Every plugin is bypassed: turn them back on one strip at a time to find the one that crashes' });
          }}>Bypass all plugins</button>
          <button title="Unload every plugin until you turn safe mode off (the show keeps them)" onClick={() => {
            if (!s.safeMode) s.dispatch({ type: 'plugins.safeMode', args: {} });
            useNative.setState({ crashed: false, notice: 'Safe mode: no plugins are loaded. Click SAFE MODE in the top bar to load them again.' });
          }}>Safe mode</button>
          <button onClick={() => useNative.setState({ crashed: false })}>Dismiss</button>
        </div>
      )}
      {!EMBEDDED && native.status === 'error' && <div className="error-bar">{native.error}</div>}
      {!EMBEDDED && !engine && native.status !== 'connected' && <div className="engine-hint">Audio is off — the console is fully usable, but click <b>Start audio</b> for the browser engine, or <b>Connect engine</b> for native audio with VST3/AU plugins.</div>}
      <main className="content">
        {tab === 'mix' && <MixView />}
        {tab === 'timeline' && <TimelineView />}
        {tab === 'scenes' && <ScenesView />}
        {tab === 'setup' && <SetupView />}
        {tab === 'io' && <IOView />}
        {__MERGE_INTELLIGENCE__ && tab === 'intel' && <IntelligenceView />}
      </main>
    </div>
  );
}

/** Console lock: covers everything; unlock by holding the button for a second and a half. */
function LockScreen() {
  const [held, setHeld] = useState(0);
  const timer = useRef<number | null>(null);
  const stop = () => {
    if (timer.current) window.clearInterval(timer.current);
    timer.current = null;
    setHeld(0);
  };
  const start = () => {
    stop();
    const t0 = performance.now();
    timer.current = window.setInterval(() => {
      const p = Math.min(1, (performance.now() - t0) / 1500);
      setHeld(p);
      if (p >= 1) {
        stop();
        useConsole.getState().dispatch({ type: 'console.lock', args: {} });
      }
    }, 30);
  };
  useEffect(() => {
    // swallow every key while locked (user keys set to Lock / unlock still work via their hotkey)
    const block = (e: KeyboardEvent) => {
      const s = useConsole.getState();
      const hk = eventToHotkey(e);
      if (hk && s.userKeys.some((k) => k.hotkey === hk && k.actions.some((a) => a.type === 'console.lock'))) return;
      e.stopPropagation();
      e.preventDefault();
    };
    window.addEventListener('keydown', block, true);
    return () => {
      window.removeEventListener('keydown', block, true);
      stop();
    };
  }, []);
  return (
    <div className="lock-screen" role="dialog" aria-label="Console locked" onContextMenu={(e) => e.preventDefault()}>
      <div className="lock-box">
        <div className="lock-title">Console locked</div>
        <div className="hint">Audio keeps running. Faders, keys, MIDI and surfaces do nothing until you unlock.</div>
        <button
          className="lock-hold"
          onPointerDown={start}
          onPointerUp={stop}
          onPointerLeave={stop}
          onPointerCancel={stop}
          style={{ ['--held' as string]: `${Math.round(held * 100)}%` }}
        >
          Hold to unlock
        </button>
      </div>
    </div>
  );
}

/** Timed backups: pick one to open (it opens untitled; the current show is autosaved first). */
function BackupsDialog({ onClose }: { onClose: () => void }) {
  const list = useNative((n) => n.backups);
  const [armed, setArmed] = useState<string | null>(null);
  return (
    <div className="lock-screen" role="dialog" aria-label="Restore a backup" onClick={onClose}>
      <div className="lock-box backups-box" onClick={(e) => e.stopPropagation()}>
        <div className="lock-title">Restore a backup</div>
        <div className="hint">A copy of the show is kept every 5 minutes while it changes, for 7 days. Opening one replaces what is open now (click twice).</div>
        <div className="backups-list">
          {!list && <div className="hint">Loading…</div>}
          {list && !list.length && <div className="hint">No backups yet.</div>}
          {list?.map((b) => (
            <button
              key={b.file}
              className={'menu-item' + (armed === b.file ? ' danger' : '')}
              onClick={() => {
                if (armed !== b.file) return setArmed(b.file);
                sendNative({ type: 'show.backups.open', file: b.file });
                onClose();
              }}
            >
              {armed === b.file ? 'Click again to open ' : ''}
              {b.file.replace(/\.merge\.json$/, '')}
              <span className="hint"> · {new Date(b.time).toLocaleString()} · {Math.max(1, Math.round(b.size / 1024))} KB</span>
            </button>
          ))}
        </div>
        <button onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
