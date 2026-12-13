// Link between the console UI and the native Merge Engine (engine/), over a
// localhost WebSocket. The UI stays the source of truth: it compiles the console
// state into a mix plan and streams it; the engine streams back meters, loudness,
// device info and plugin state. Protocol: engine/PROTOCOL.md.

import { create } from 'zustand';
import { buildMixPlan } from '../core/plan';
import { startRemoteFeed } from './remoteFeed';
import { setNativePlugins, type PluginFormat } from '../core/plugins';
import { parseShow, serializeShow, stateOnly, useConsole } from '../core/store';
import { withoutHistory } from '../core/history';
import { clipFiles, describeMissing, relinkClips } from '../core/portable';
import { oscCalls } from '../control/osc';
import type { SoakReport } from '../core/soakReport';
import { importLogic } from '../core/logicImport';
import { crashNotice, setPluginOffEverywhere, type CrashedPlugin } from '../core/pluginOff';
import { loadPresets, setPresetStorage } from '../core/stripPresets';
import { attachNative, nativeDevices, nativeNetStatus, receiveMidi, receiveSurfaceSettings, setSurfaceSaver } from '../control/surface/io';
import { takesToClips, type AudioFileInfo } from '../core/multitrack';
import { services } from '../core/services';
import { addPeaks, getMedia } from '../audio/media';
import { emptyShow, newId } from '../core/defaults';
import { EMBEDDED, EMBEDDED_URL } from './embedded';
import { parseProfile } from '../intelligence/balance';
import type { ConsoleState, InsertSlot, SavedAudioDevice } from '../core/types';
import type { LoudnessReading, MeterReading } from '../audio/engine';

export const DEFAULT_ENGINE_URL = 'ws://127.0.0.1:18620';

export interface NativeParam {
  id: string;
  name: string;
  value: number; // normalised 0..1
  text: string;
  label: string;
  steps: number;
}

export interface NativeInsert {
  /** instantiating: licence check / activation dialog may be in progress */
  loading?: boolean;
  name?: string;
  latency?: number;
  hasEditor?: boolean;
  editorOpen?: boolean;
  error?: string;
  params: NativeParam[];
  /** from the plugin's description: which plugin map applies */
  vendor?: string;
  version?: string;
  format?: string;
  /** an Audio Unit without Apple Silicon code: macOS runs it in a helper process (Rosetta) */
  intelOnly?: boolean;
  /** the plugin has a sidechain input (a key can be chosen for it) */
  sidechain?: boolean;
}

export interface NativeDevice {
  virtual: boolean;
  deviceType?: string;
  inputDevice?: string;
  outputDevice?: string;
  /** different input and output devices (macOS): which one is the clock ('' = bridged without one) */
  masterClock?: string;
  /** the two devices are open as one, clocked by the master */
  clockActive?: boolean;
  sampleRate: number;
  bufferSize: number;
  latencyMs?: number;
  inputs: string[];
  outputs: string[];
  sampleRates?: number[];
  bufferSizes?: number[];
  types: { name: string; inputs: string[]; outputs: string[] }[];
}

/** Performance over the last second. Load and peak are fractions of the audio block budget. */
export interface NativePerf {
  load: number;
  peak: number;
  late: number;
  disk: number;
  xruns: number;
  playing: boolean;
  threads?: number;
  /** multi-core processing switched on (engine menu) */
  /** multi-core paused after a plugin stalled on a worker thread */
  stalledOff?: boolean;
  /** the audio engine has been inside one block this long (ms): stuck, most likely in a plugin */
  stuckMs?: number;
  /** the plugins that took the most processing time last second: [name, strip, share of one core] */
  top?: [string, string, number][];
  /** the critical path: the heaviest chain that must run in order (channel -> buses -> Main LR),
   *  share of one core in total and per strip; more cores can't bring the load below it */
  path?: { share: number; strips: [string, number][] };
  /** delay compensation the show needs, and the most the engine lines up (samples) */
  pdc?: number;
  pdcCap?: number;
  /** plugins with long latency: [name, strip, samples] */
  latent?: [string, string, number][];
  /** the audio device is open but asked for no audio in the last second */
  noBlocks?: boolean;
  /** the plugin it is inside, if known */
  stuckIn?: string;
  /** when the console received this report (performance.now()); reports come once a second */
  at?: number;
}

interface NativeState {
  status: 'off' | 'connecting' | 'connected' | 'error';
  url: string;
  version?: string;
  error?: string;
  device?: NativeDevice;
  scan?: { progress: number; file: string; format?: string; seconds?: number; index?: number; total?: number };
  /** result of the last plugin scan, e.g. "Scan finished: 152 plugins found" */
  scanResult?: string;
  scanning: boolean;
  blacklisted: string[];
  pdc: number;
  /** audio performance over the last second (engine) */
  perf?: NativePerf;
  inserts: Record<string, NativeInsert>;
  /** show file on disk (embedded app) */
  showPath?: string;
  /** short status line, e.g. "Saved" */
  notice?: string;
  /** a multitrack import waiting for the engineer to confirm which file goes on which channel */
  pendingMultitrack?: AudioFileInfo[];
  /** the engine quit unexpectedly last time (most likely a plugin): offer to bypass plugins */
  crashed?: boolean;
  /** the plugin blamed for that crash, until it's found in the show and switched off */
  crashedPlugin?: CrashedPlugin;
  /** audio files the open show plays that couldn't be found (old paths) */
  missingMedia?: string[];
  /** plugins in the open show that this computer doesn't have, e.g. "Pro-Q 3 (Kick, Snare)" */
  missingPlugins?: string;
  /** soak-test recording state (engine), and the last report it sent */
  soak?: { active: boolean; name?: string; elapsed?: number; folder?: string; events?: number };
  soakReport?: SoakReport | null;
  /** OSC control (Setup → Surfaces): listening state from the engine */
  osc?: { enabled: boolean; port: number; listening: boolean; error?: string; last?: string };
  /** booth remote: a page on another computer that watches the console (and with the PIN, rides faders) */
  remote?: { enabled: boolean; port: number; listening: boolean; error?: string; urls: string[]; viewers: number; controllers: number; pin: string };
  /** timed show backups on disk, newest first (asked for by the restore menu) */
  backups?: { file: string; time: number; size: number }[];
  /** a plugin stalled a mixer worker: offer to switch it off */
  stalled?: { slotId: string; plugin: string; strip: string };
  /** sequential plugin loading in progress */
  pluginLoad?: { done: number; total: number; name: string; strip: string };
  /** the loading screen: at app start it first offers the shows to open ('pick'), then shows the
   *  chosen show coming up: its audio device, its plugins, its audio files ('load') */
  splash?: { phase: 'pick' | 'load'; showReady: boolean; wantedDevice?: string; media?: 'checking' | 'done' | 'none' };
  /** shows opened or saved lately, and the last session (the loading screen offers them) */
  recentShows?: { path: string; name: string; time: number }[];
  lastSession?: { time: number; name: string } | null;
  /** plugin GUI currently docked in the Merge window */
  docked?: { slotId: string; name: string; width: number; height: number } | null;
  /** the engine can't dock plugin GUIs (e.g. Linux): show parameters instead */
  dockUnavailable?: boolean;
}

export const useNative = create<NativeState>(() => ({
  status: 'off',
  url: DEFAULT_ENGINE_URL,
  scanning: false,
  blacklisted: [],
  pdc: 0,
  inserts: {},
  // the app starts on the loading screen; a browser preview doesn't
  splash: EMBEDDED ? { phase: 'pick', showReady: false } : undefined,
}));

let ws: WebSocket | null = null;
let unsubscribe: (() => void) | null = null;
let lastPlanJson = '';
let planTimer: ReturnType<typeof setTimeout> | null = null;
let meters = new Map<string, MeterReading>();
/** Each channel's source before gain, [peak, rms] (linear), with every meter frame (line check). */
const inputListeners = new Set<(levels: [number, number][]) => void>();
export function onInputLevels(fn: (levels: [number, number][]) => void): () => void {
  inputListeners.add(fn);
  return () => inputListeners.delete(fn);
}
/** Intelligence: each channel's K-weighted power after its plugins, and the program's momentary loudness. */
const kpowListeners = new Set<(kp: number[], progMom: number | null) => void>();
export function onKPower(fn: (kp: number[], progMom: number | null) => void): () => void {
  kpowListeners.add(fn);
  return () => kpowListeners.delete(fn);
}
/** Intelligence: each channel's tone after its plugins (9 octave band powers, or null), about 7 times a second. */
const toneListeners = new Set<(tb: (number[] | null)[]) => void>();
export function onTone(fn: (tb: (number[] | null)[]) => void): () => void {
  toneListeners.add(fn);
  return () => toneListeners.delete(fn);
}
/** Intelligence: each bus's [mid, side] mean squares after its fader (or -1), with every meter frame. */
const spaceListeners = new Set<(bs: (number[] | -1 | null)[]) => void>();
export function onBusSpace(fn: (bs: (number[] | -1 | null)[]) => void): () => void {
  spaceListeners.add(fn);
  return () => spaceListeners.delete(fn);
}
let loudness: LoudnessReading = { momentary: -Infinity, shortTerm: -Infinity, integrated: -Infinity, peak: [0, 0] };

export const isNativeConnected = () => useNative.getState().status === 'connected';
export const readNativeMeters = () => meters;
export const readNativeLoudness = () => loudness;

/** Program true peak (dBTP): latest and max hold since reset. */
let truePeak = { tpDb: -Infinity, tpMaxDb: -Infinity };
export const readNativeTruePeak = () => truePeak;
export function resetNativeTruePeakHold() {
  truePeak = { ...truePeak, tpMaxDb: -Infinity };
}

/** The Mac's web view drops the connection on any single message over about 1 MB, so long
 *  messages (both ways) travel in pieces and are put back together on the other side. */
const MAX_PIECE = 8000;
let chunkSeq = 0;
function wsSend(text: string) {
  if (ws?.readyState !== WebSocket.OPEN) return;
  if (text.length <= MAX_PIECE) {
    ws.send(text);
    return;
  }
  const id = ++chunkSeq;
  const pieces: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(text.length, at + MAX_PIECE);
    // never split a character made of two UTF-16 code units
    if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
    pieces.push(text.slice(at, end));
    at = end;
  }
  pieces.forEach((data, i) => ws!.send(JSON.stringify({ type: 'chunk', id, i, n: pieces.length, data })));
}
const incoming = new Map<number, string[]>();
/** Returns the whole message once its last piece is in, otherwise null. */
function takeChunk(m: { id: number; i: number; n: number; data: string }): string | null {
  const parts = incoming.get(m.id) ?? [];
  parts[m.i] = m.data;
  incoming.set(m.id, parts);
  if (m.i !== m.n - 1) return null;
  incoming.delete(m.id);
  return parts.join('');
}

export function sendNative(msg: object) {
  wsSend(JSON.stringify(msg));
}

let boothFeedStarted = false;
/** The booth remote's feed (state + meters to the network page while one is open); once per app run. */
function startBoothFeed() {
  if (boothFeedStarted) return;
  boothFeedStarted = true;
  startRemoteFeed({
    viewers: () => (useNative.getState().status === 'connected' ? useNative.getState().remote?.viewers ?? 0 : 0),
    state: () => stateOnly(useConsole.getState()),
    device: () => {
      const d = useNative.getState().device;
      if (!d) return undefined;
      return { name: d.virtual ? 'No audio device' : d.inputDevice || d.outputDevice, sampleRate: d.sampleRate, bufferSize: d.bufferSize };
    },
    meters: () => meters,
    loudness: () => loudness,
    perf: () => {
      const p = useNative.getState().perf;
      return p ? { load: p.load, xruns: p.xruns, late: p.late } : undefined;
    },
    send: sendNative,
  });
}

/** Inside the app: write a line to the engine's log (console errors and start-up steps). */
export function uiLog(text: string) {
  if (EMBEDDED) sendNative({ type: 'ui.log', text: text.slice(0, 500) });
}

// ---- start-up tracing (inside the app): what arrives, how long it takes, when the console is busy
const seenTypes = new Set<string>();
const t0 = performance.now();
const since = () => `${Math.round(performance.now() - t0)} ms`;
const errText = (err: unknown) => (err instanceof Error ? `${err.message} @ ${(err.stack ?? '').split('\n').slice(0, 3).join(' | ')}` : String(err));
let tracingStarted = false;
function startTracing() {
  if (tracingStarted || !EMBEDDED) return;
  tracingStarted = true;
  window.addEventListener('error', (e) => uiLog(`error: ${e.message} (${e.filename}:${e.lineno})`));
  window.addEventListener('unhandledrejection', (e) => uiLog(`unhandled: ${errText(e.reason)}`));
  const origError = console.error.bind(console);
  console.error = (...a: unknown[]) => {
    origError(...a);
    uiLog(`console error: ${a.map((x) => (x instanceof Error ? errText(x) : String(x))).join(' ')}`);
  };
  // the console's own heartbeat: a long gap means its JavaScript was busy (UI frozen, nothing sent)
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    if (now - last > 2000) uiLog(`console was busy for ${Math.round(now - last)} ms (at ${since()})`);
    last = now;
  }, 500);
}

/** Plugin settings the engine has (per slot): when the show's copy changes for another reason
 *  (a scene recall, opening a show), the engine is sent the show's settings. */
const engineState = new Map<string, string>();
function syncPluginStates() {
  const s = useConsole.getState();
  const loaded = useNative.getState().inserts;
  for (const list of [...s.channels.map((c) => c.inserts), ...s.buses.map((b) => b.inserts), s.main.inserts]) {
    for (const ins of list) {
      if (!ins.state || engineState.get(ins.id) === ins.state) continue;
      const n = loaded[ins.id];
      if (!n || n.loading || n.error || n.params === undefined) continue; // sent on insert.ready instead
      engineState.set(ins.id, ins.state);
      sendNative({ type: 'insert.setState', slotId: ins.id, state: ins.state });
    }
  }
}

// ---- transport (native virtual soundcheck): the engine owns the playhead
let enginePos = { pos: 0, run: false, at: 0 };
const nativePlayhead = () => enginePos.pos + (enginePos.run ? (performance.now() - enginePos.at) / 1000 : 0);

function sendTransport(st: ConsoleState, seek: number | null) {
  const t = st.transport;
  sendNative({
    type: 'transport',
    playing: t.playing,
    recording: t.recording,
    program: t.recordProgram,
    seek,
    show: st.showName,
    // a loop of a few frames (left in older shows by a slip on the ruler) is ignored: it would trap playback
    loop: t.loop && t.loop.end - t.loop.start >= 0.25 ? { on: t.loop.on, start: t.loop.start, end: t.loop.end } : { on: false, start: 0, end: 0 },
    armed: st.channels.filter((c) => c.recArm).map((c) => ({ id: c.id, name: c.name, stereo: !!c.stereo })),
  });
}

function onTransportChange(st: ConsoleState, prev: ConsoleState) {
  const t = st.transport, p = prev.transport;
  if (t === p) return;
  const starting = (t.playing || t.recording) && !(p.playing || p.recording);
  const stopping = !(t.playing || t.recording) && (p.playing || p.recording);
  // stopping copies the engine's playhead into position: that's not a jump
  const jumped = t.position !== p.position && !stopping;
  if (starting || jumped || t.playing !== p.playing || t.recording !== p.recording || t.recordProgram !== p.recordProgram || t.loop !== p.loop)
    sendTransport(st, starting || jumped ? t.position : null);
}

/** Waveform overviews for clips whose audio is on disk. */
const peaksAsked = new Set<string>();
if (typeof window !== 'undefined') {
  const files = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
  window.addEventListener('dragover', (e) => { if (files(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; } });
  window.addEventListener('drop', (e) => { if (files(e)) e.preventDefault(); });
}

const intelOnlyNames = new Set<string>();
/** Tell the engineer about plugins macOS has to run under Rosetta (they can make playback break up). */
function noteIntelOnly(name: string) {
  intelOnlyNames.add(name);
  const list = [...intelOnlyNames];
  useNative.setState({ notice: `Intel-only plugin${list.length > 1 ? 's' : ''} (no Apple Silicon version): ${list.join(', ')}. macOS runs ${list.length > 1 ? 'them' : 'it'} in a separate helper process, which can make playback break up: update or bypass ${list.length > 1 ? 'them' : 'it'}.` });
}

export function askPeaks(st: ConsoleState) {
  for (const c of st.clips)
    if (c.file && !getMedia(c.bufferId) && !peaksAsked.has(c.file)) {
      peaksAsked.add(c.file);
      sendNative({ type: 'media.peaks', file: c.file });
    }
}

function schedulePlan() {
  // the app's loading screen: no show is chosen yet, so nothing plays (the console's built-in demo
  // show has test sources: noise, tone, speech)
  if (EMBEDDED && !autosaveReady) return;
  if (planTimer) return;
  planTimer = setTimeout(() => {
    planTimer = null;
    const json = JSON.stringify(buildMixPlan(stateOnly(useConsole.getState())));
    if (json !== lastPlanJson) {
      if (!lastPlanJson) uiLog(`first mix sent (${since()})`);
      lastPlanJson = json;
      wsSend(`{"type":"plan","plan":${json}}`);
    }
    // plugin settings after the plan: the engine keeps them for plugins still queued and applies
    // each before that plugin joins the audio path (sequential loading)
    syncPluginStates();
  }, 15);
}

/** Find an insert slot anywhere in the console. */
function findSlot(s: ConsoleState, slotId: string): InsertSlot | undefined {
  for (const c of s.channels) for (const i of c.inserts) if (i.id === slotId) return i;
  for (const b of s.buses) for (const i of b.inserts) if (i.id === slotId) return i;
  return s.main.inserts.find((i) => i.id === slotId);
}

/** Plugin updates (states, names) for the show, gathered and applied together: with a big show
 *  (166 plugins from a Logic template) one console update per message made the UI crawl. */
const pendingSlots = new Map<string, Partial<InsertSlot>>();
let slotTimer: ReturnType<typeof setTimeout> | null = null;
function patchSlot(slotId: string, patch: Partial<InsertSlot>) {
  pendingSlots.set(slotId, { ...pendingSlots.get(slotId), ...patch });
  if (!slotTimer) slotTimer = setTimeout(flushSlots, 250);
}
function flushSlots() {
  slotTimer = null;
  if (!pendingSlots.size) return;
  const p = new Map(pendingSlots);
  pendingSlots.clear();
  const fix = (list: InsertSlot[]) => (list.some((i) => p.has(i.id)) ? list.map((i) => (p.has(i.id) ? { ...i, ...p.get(i.id) } : i)) : list);
  // what the engine reports back (plugin settings, a name) isn't an undo step
  withoutHistory(() => useConsole.getState().update((s) => ({
    channels: s.channels.map((c) => (c.inserts.some((i) => p.has(i.id)) ? { ...c, inserts: fix(c.inserts) } : c)),
    buses: s.buses.map((b) => (b.inserts.some((i) => p.has(i.id)) ? { ...b, inserts: fix(b.inserts) } : b)),
    main: s.main.inserts.some((i) => p.has(i.id)) ? { ...s.main, inserts: fix(s.main.inserts) } : s.main,
  })));
}

/** Live plugin info (loading, params, window open) for the UI, applied in batches too. */
const pendingInserts = new Map<string, Partial<NativeInsert>>();
let insertTimer: ReturnType<typeof setTimeout> | null = null;
const setInsert = (slotId: string, patch: Partial<NativeInsert>) => {
  pendingInserts.set(slotId, { ...pendingInserts.get(slotId), ...patch });
  if (!insertTimer) insertTimer = setTimeout(flushInserts, 60);
};
function flushInserts() {
  insertTimer = null;
  if (!pendingInserts.size) return;
  const p = new Map(pendingInserts);
  pendingInserts.clear();
  useNative.setState((st) => {
    const inserts = { ...st.inserts };
    for (const [id, patch] of p) inserts[id] = { ...(inserts[id] ?? { params: [] }), ...patch };
    return { inserts };
  });
}
/** A slot's params as they will be once pending updates are applied. */
const currentParams = (slotId: string) => pendingInserts.get(slotId)?.params ?? useNative.getState().inserts[slotId]?.params;

function mapFormat(f: string): PluginFormat {
  return f === 'vst3' ? 'vst3' : f === 'audiounit' || f === 'au' ? 'au' : 'vst3';
}

/**
 * The plugin that crashed Merge last time, switched off in `show` (before it's loaded, so the
 * engine never loads it). Clears the pending crash once found.
 */
function withCrashedPluginOff<S extends ConsoleState>(show: S): S {
  const p = useNative.getState().crashedPlugin;
  if (!p) return show;
  // every copy of that plugin, not just the one that crashed: the others would crash Merge next
  const { state, strips, count } = setPluginOffEverywhere(show, p.slotId);
  if (!count) return show;
  uiLog(`switched off ${count} × ${p.name} (${strips.join(', ')}): it crashed Merge last time`);
  useNative.setState({
    crashedPlugin: undefined,
    crashed: false,
    notice:
      count > 1
        ? `${p.name} crashed Merge ${p.kind === 'load' ? 'while it was loading' : 'while it was processing audio'}, so all ${count} copies are switched off (${strips.join(', ')}); their settings are kept. Turn them back on from each rack menu when you want to try again.`
        : crashNotice(p, strips[0]),
  });
  return state;
}

/** Apply a pending crashed plugin to the open show; `final`: if it isn't there, fall back to the bypass-all offer. */
function applyCrashedPlugin(final: boolean) {
  const p = useNative.getState().crashedPlugin;
  if (!p) return;
  const cur = useConsole.getState();
  const next = withCrashedPluginOff(cur);
  if (next !== cur) cur.update(() => ({ channels: next.channels, buses: next.buses, main: next.main }));
  else if (final) useNative.setState({ crashedPlugin: undefined, crashed: true });
}

function onMessage(m: any) {
  switch (m.type) {
    case 'hello':
      useNative.setState({ version: m.version });
      if (m.crashedPlugin?.slotId) {
        useNative.setState({ crashedPlugin: m.crashedPlugin });
        // a show that's already open (reconnect): switch it off now; otherwise when the show loads
        if (autosaveReady || !EMBEDDED) applyCrashedPlugin(true);
      } else if (m.crashed) useNative.setState({ crashed: true });
      break;
    case 'device':
      useNative.setState({ device: m });
      // the open show remembers the device it runs on (opening it again starts the engine on it):
      // when the engineer picks one, or the show has none yet. Never a fallback (the show's own
      // interface missing today must not replace it)
      if (EMBEDDED && autosaveReady && !m.virtual && (userChoseDevice || !useConsole.getState().audioDevice)) {
        userChoseDevice = false;
        const dev: SavedAudioDevice = { deviceType: m.deviceType, inputDevice: m.inputDevice, outputDevice: m.outputDevice, sampleRate: m.sampleRate, bufferSize: m.bufferSize, masterClock: m.masterClock || undefined };
        if (JSON.stringify(dev) !== JSON.stringify(useConsole.getState().audioDevice ?? null)) withoutHistory(() => useConsole.getState().update(() => ({ audioDevice: dev })));
      }
      break;
    case 'show.recent':
      useNative.setState({ recentShows: Array.isArray(m.list) ? m.list : [], lastSession: m.last && typeof m.last === 'object' ? m.last : null });
      break;
    case 'show.openFailed':
      useNative.setState({ notice: `Couldn't open ${String(m.path).split(/[\\/]/).pop()}: it was moved or deleted` });
      sendNative({ type: 'show.recent' });
      break;
    case 'plugins': {
      const tp = performance.now();
      setNativePlugins(
        (m.list as any[]).map((p) => ({
          id: p.id,
          name: p.name,
          vendor: p.vendor,
          format: mapFormat(p.format),
          category: String(p.category || 'Effect').split('|').pop() || 'Effect',
          params: [],
        })),
      );
      useNative.setState((st) => ({ scanning: !!m.scanning && st.scanning, blacklisted: m.blacklisted ?? [], scan: m.scanning && st.scanning ? st.scan : undefined }));
      if (EMBEDDED) {
        uiLog(`plugin list: ${(m.list as any[]).length} plugins stored in ${Math.round(performance.now() - tp)} ms`);
        requestAnimationFrame(() => uiLog(`plugin list on screen ${Math.round(performance.now() - tp)} ms after it arrived`));
      }
      break;
    }
    case 'plugins.scan':
      useNative.setState({ scanning: true, scanResult: undefined, scan: { progress: m.progress, file: m.file, format: m.format, seconds: m.seconds, index: m.index, total: m.total } });
      break;
    case 'plugins.scanDone':
      useNative.setState({ scanning: false, scan: undefined, scanResult: `Scan finished: ${m.count} plugin${m.count === 1 ? '' : 's'} found${m.skipped ? `, ${m.skipped} skipped` : ''}` });
      break;
    case 'meters': {
      if (m.in) for (const fn of inputListeners) fn(m.in as [number, number][]);
      if (m.kp) for (const fn of kpowListeners) fn(m.kp as number[], m.loud?.[0] ?? null);
      if (m.tb) for (const fn of toneListeners) fn(m.tb as (number[] | null)[]);
      if (m.bs) for (const fn of spaceListeners) fn(m.bs as (number[] | -1 | null)[]);
      const next = new Map<string, MeterReading>();
      (m.ch as [number, number, number?][]).forEach(([peak, gr, r], i) => next.set(`ch${i + 1}`, { peak, gr, peakR: r ?? peak }));
      (m.bus as [number, number][]).forEach(([l, r], i) => next.set(`bus${i + 1}`, { peak: l, peakR: r }));
      next.set('main', { peak: m.main[0], peakR: m.main[1] });
      next.set('monitor', { peak: m.mon[0], peakR: m.mon[1] });
      meters = next;
      const f = (x: number | null) => (x === null || x === undefined ? -Infinity : x);
      loudness = { momentary: f(m.loud[0]), shortTerm: f(m.loud[1]), integrated: f(m.loud[2]), peak: [m.main[0], m.main[1]] };
      if (m.pdc !== useNative.getState().pdc) useNative.setState({ pdc: m.pdc });
      if (typeof m.pos === 'number') enginePos = { pos: m.pos, run: !!m.run, at: performance.now() };
      if (m.rec?.overrun && !useNative.getState().notice?.startsWith('Recording')) useNative.setState({ notice: 'Recording: the disk is not keeping up, some audio was dropped' });
      if (m.tp) {
        const tpDb = 20 * Math.log10(Math.max(m.tp[0], m.tp[1], 1e-9));
        truePeak = { tpDb, tpMaxDb: Math.max(truePeak.tpMaxDb, tpDb) };
      }
      break;
    }
    case 'insert.loading':
      setInsert(m.slotId, { loading: true, error: undefined });
      break;
    case 'insert.ready': {
      if (missingSlots.delete(m.slotId)) reportMissingPlugins();
      setInsert(m.slotId, { loading: false, name: m.name, latency: m.latency, hasEditor: m.hasEditor, params: m.params, error: undefined, vendor: m.vendor, version: m.version, format: m.format, intelOnly: !!m.intelOnly, sidechain: !!m.sidechain });
      if (m.intelOnly) noteIntelOnly(m.name);
      const slot = findSlot(stateOnly(useConsole.getState()), m.slotId);
      if (slot?.state && !m.stateApplied) {
        engineState.set(m.slotId, slot.state);
        sendNative({ type: 'insert.setState', slotId: m.slotId, state: slot.state });
      }
      if (slot && slot.pluginName !== m.name) patchSlot(m.slotId, { pluginName: m.name });
      break;
    }
    case 'insert.params': {
      const cur = currentParams(m.slotId);
      if (!cur) break;
      const byId = new Map((m.params as NativeParam[]).map((p) => [p.id, p]));
      setInsert(m.slotId, { params: cur.map((p) => byId.get(p.id) ?? p) });
      break;
    }
    case 'perf':
      useNative.setState({ perf: { load: m.load, peak: m.peak, late: m.late, disk: m.disk, xruns: m.xruns, playing: m.playing, threads: m.threads, stalledOff: m.stalledOff, stuckMs: m.stuckMs, stuckIn: m.stuckIn, noBlocks: m.noBlocks, top: m.top, path: m.path, pdc: m.pdc, pdcCap: m.pdcCap, latent: m.latent, at: performance.now() }, ...(m.soak ? { soak: m.soak } : {}) });
      break;
    case 'mix.stalled': {
      // strips: channels 0..63, then buses as 64 + bus
      const st = useConsole.getState();
      const isBus = m.channel >= 64;
      const strip = isBus ? st.buses[m.channel - 64] : st.channels[m.channel];
      const what = strip?.name ? `"${strip.name}"` : isBus ? `bus ${m.channel - 63}` : `channel ${m.channel + 1}`;
      const plugin: string = m.plugin || '';
      useNative.setState({
        notice: `Multi-core switched off: ${plugin ? `${plugin} on ${what}` : `the plugins on ${what}`} stalled on a worker thread. It was left out while it was stuck; everything else kept playing. Turn multi-core back on in the engine menu to try again.`,
        stalled: m.slotId ? { slotId: m.slotId, plugin: plugin || 'the plugin', strip: what } : undefined,
      });
      break;
    }
    case 'intel.opened':
      if (m.text) {
        try {
          const profile = parseProfile(m.text);
          useConsole.getState().update(() => ({ intelProfile: profile }));
          useNative.setState({ notice: `Sound Profile loaded: ${profile.name}` });
        } catch (err) {
          useNative.setState({ notice: `${err instanceof Error ? err.message : err}` });
        }
      }
      break;
    case 'intel.saved':
      useNative.setState({ notice: m.ok ? `Saved ${m.name}` : `Could not save ${m.name}` });
      break;
    case 'insert.state':
      engineState.set(m.slotId, m.state);
      patchSlot(m.slotId, { state: m.state });
      break;
    case 'insert.bypass': // bypass switched in the plugin's own window
      patchSlot(m.slotId, { bypass: !!m.bypass });
      break;
    case 'insert.error':
      setInsert(m.slotId, { loading: false, error: m.message });
      if (m.missing) {
        missingSlots.add(m.slotId);
        reportMissingPlugins();
      }
      break;
    case 'insert.editor':
      setInsert(m.slotId, { editorOpen: m.open });
      break;
    case 'show.autosave':
      // embedded app start-up: reopen the last show, then begin autosaving
      if (!autosaveReady) {
        if (m.text) {
          try {
            const show = withCrashedPluginOff(parseShow(m.text));
            applyShowDevice(show);
            useConsole.getState().loadShow(show);
            uiLog(`restored show "${useConsole.getState().showName}"`);
            afterShowOpened();
          } catch (err) {
            console.error('Could not restore the last show', err);
            uiLog(`could not restore the last show: ${err}`);
          }
        } else uiLog('no saved show found: starting with the default show');
        if (useNative.getState().splash) useNative.setState((st) => ({ splash: { ...(st.splash ?? { media: 'none' as const }), phase: 'load', showReady: true } }));
        autosaveReady = true;
        schedulePlan(); // a show is chosen: its mix goes to the engine now (it was held back until here)
        applyCrashedPlugin(true);
      }
      break;
    case 'insert.docked':
      if (m.error) uiLog(`dock unavailable: ${m.error}`);
      useNative.setState({ docked: m.slotId ? { slotId: m.slotId, name: m.name, width: m.width, height: m.height } : null, ...(m.error ? { dockUnavailable: true } : {}) });
      break;
    case 'show.saved':
      useNative.setState({ showPath: m.ok ? m.path : useNative.getState().showPath, notice: m.ok ? `Saved ${String(m.path).split(/[\\/]/).pop()}` : 'Save failed' });
      break;
    case 'plugins.progress':
      useNative.setState({ pluginLoad: m.finished ? undefined : { done: m.done, total: m.total, name: m.name, strip: m.strip } });
      break;
    case 'presets':
      loadPresets(m.text);
      break;
    case 'surfaces':
      receiveSurfaceSettings(m.text ?? null);
      break;
    case 'soak.status':
      useNative.setState({ soak: m.status });
      break;
    case 'soak.report':
      useNative.setState({ soakReport: m.report && typeof m.report === 'object' ? (m.report as SoakReport) : null });
      break;
    case 'soak.exported':
      useNative.setState({ notice: m.ok ? `Soak report saved: ${String(m.path).split(/[\\/]/).pop()}` : 'Could not save the soak report' });
      break;
    case 'osc.status':
      useNative.setState({ osc: { enabled: !!m.enabled, port: m.port, listening: !!m.listening, error: m.error || undefined, last: useNative.getState().osc?.last } });
      break;
    case 'remote.status':
      useNative.setState({ remote: { enabled: !!m.enabled, port: m.port, listening: !!m.listening, error: m.error || undefined, urls: Array.isArray(m.urls) ? m.urls : [], viewers: Number(m.viewers) || 0, controllers: Number(m.controllers) || 0, pin: String(m.pin ?? '') } });
      break;
    case 'osc': {
      const args: unknown[] = Array.isArray(m.args) ? m.args : [];
      const st = useConsole.getState();
      const r = oscCalls(stateOnly(st), String(m.address), args);
      if (r.calls.length) st.dispatch(r.calls);
      if (r.key) {
        if (r.key.down === 'tap') {
          st.pressKey(r.key.id);
          useConsole.getState().releaseKey(r.key.id);
        } else if (r.key.down) st.pressKey(r.key.id);
        else st.releaseKey(r.key.id);
      }
      const osc = useNative.getState().osc;
      if (osc) useNative.setState({ osc: { ...osc, last: `${m.address} ${args.join(' ')}`.trim() } });
      break;
    }
    case 'midi.devices':
      nativeDevices(m);
      break;
    case 'midi.in':
      receiveMidi(m.port, m.msgs);
      break;
    case 'netmidi':
      nativeNetStatus(m);
      break;
    case 'record.done': {
      const st = useConsole.getState();
      if (m.error) {
        useNative.setState({ notice: m.error });
        st.update((x) => ({ transport: { ...x.transport, recording: false } }));
        break;
      }
      const clips = takesToClips(st, m.takes ?? []);
      st.update((x) => ({ clips: [...x.clips, ...clips] }));
      useNative.setState({ notice: `Recorded ${clips.length} track${clips.length === 1 ? '' : 's'} to ${m.folder}${m.overrun ? ' (the disk fell behind: some audio is missing)' : ''}` });
      askPeaks(useConsole.getState());
      break;
    }
    case 'media.imported': {
      const st = useConsole.getState();
      const files = (m.files ?? []) as AudioFileInfo[];
      if (m.track === 'multitrack') {
        // a multitrack: the engineer confirms which file goes on which channel first (MultitrackImport)
        if (files.length) useNative.setState({ pendingMultitrack: files });
      } else if (typeof m.track === 'string') {
        let at = services.playhead();
        const clips = files.map((f) => {
          const c = { id: newId('clip'), trackId: m.track, name: f.name, start: at, offset: 0, duration: f.duration, bufferId: f.file, channels: f.channels, file: f.file };
          at += f.duration;
          return c;
        });
        st.update((x) => ({ clips: [...x.clips, ...clips] }));
      }
      askPeaks(useConsole.getState());
      break;
    }
    case 'media.dropped': {
      // files dropped from Finder (the engine knows their paths): one file onto a track lane goes
      // there, at the time under the pointer; anything else goes through the multitrack review
      const files = (m.files ?? []) as AudioFileInfo[];
      if (!files.length) {
        useNative.setState({ notice: m.skipped ? 'Only audio files can be dropped here' : 'Nothing to import' });
        break;
      }
      const lane = (document.elementFromPoint(m.x, m.y) as HTMLElement | null)?.closest('[data-lane]') as HTMLElement | null;
      const st = useConsole.getState();
      const trackId = lane?.dataset.lane;
      if (files.length === 1 && trackId && st.channels.some((c) => c.id === trackId)) {
        const pps = Number(lane!.dataset.pps) || 1;
        const start = Math.max(0, (m.x - lane!.getBoundingClientRect().left) / pps);
        const f = files[0];
        st.update((x) => ({ clips: [...x.clips, { id: newId('clip'), trackId, name: f.name, start, offset: 0, duration: f.duration, bufferId: f.file, channels: f.channels, file: f.file }] }));
        askPeaks(useConsole.getState());
      } else useNative.setState({ pendingMultitrack: files });
      break;
    }
    case 'media.peaks': {
      const bin = atob(m.peaks ?? '');
      const peaks = new Float32Array(bin.length);
      for (let i = 0; i < bin.length; i++) peaks[i] = bin.charCodeAt(i) / 255;
      addPeaks(m.file, peaks, m.perSecond || 20);
      break;
    }
    case 'logic.opened':
      if (m.error) useNative.setState({ notice: m.error });
      else {
        try {
          const bin = atob(m.data);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          useNative.setState({ showPath: undefined, notice: importLogic(bytes, m.name) });
        } catch (err) {
          useNative.setState({ notice: `Could not import the Logic project: ${err}` });
        }
      }
      break;
    case 'media.checked': {
      const moved: Record<string, string> = m.moved && typeof m.moved === 'object' ? m.moved : {};
      if (Object.keys(moved).length) {
        withoutHistory(() => useConsole.getState().update((s) => relinkClips(s, moved)));
        uiLog(`relinked ${Object.keys(moved).length} audio file(s)`);
      }
      const missing: string[] = Array.isArray(m.missing) ? m.missing : [];
      if (useNative.getState().splash) useNative.setState((st) => ({ splash: st.splash && { ...st.splash, media: 'done' } }));
      useNative.setState({
        missingMedia: missing.length ? missing : undefined,
        ...(Object.keys(moved).length && !missing.length ? { notice: `Found ${Object.keys(moved).length} moved audio file${Object.keys(moved).length > 1 ? 's' : ''}` } : {}),
      });
      break;
    }
    case 'diag.saved':
      useNative.setState({ notice: m.ok ? `Diagnostics saved: ${String(m.path).split(/[\\/]/).pop()} (send this file to whoever is helping)` : 'Could not save the diagnostics' });
      break;
    case 'show.backups':
      useNative.setState({ backups: Array.isArray(m.list) ? m.list : [] });
      break;
    case 'show.opened':
      try {
        const show = parseShow(m.text);
        // its audio device first, so its plugins are prepared once, at the right rate
        applyShowDevice(show);
        useConsole.getState().loadShow(show);
        // a backup opens untitled: Save asks where, so it never overwrites the show it came from by surprise
        useNative.setState(
          m.backup
            ? { showPath: undefined, notice: `Restored backup ${m.backup}. Save it to keep it.` }
            : { showPath: m.path, notice: `Opened ${String(m.path).split(/[\\/]/).pop()}` },
        );
        afterShowOpened();
        // opened from the loading screen at app start: autosaving begins now
        if (!autosaveReady) {
          autosaveReady = true;
          schedulePlan(); // a show is chosen: its mix goes to the engine now (it was held back until here)
          applyCrashedPlugin(true);
        }
      } catch (err) {
        useNative.setState({ notice: `Could not open show: ${err}` });
      }
      break;
    case 'error':
      useNative.setState({ error: m.message });
      break;
  }
}

// ---- docked plugin GUI (embedded app) --------------------------------------
export function dockInsert(slotId: string) {
  if (useNative.getState().docked?.slotId !== slotId) sendNative({ type: 'insert.dock', slotId });
}
export function undockInsert() {
  if (useNative.getState().docked) sendNative({ type: 'insert.undock' });
}
let lastBounds = '';
/** Where the console's plugin area is (window coordinates); the engine places the GUI there. */
export function sendDockBounds(r: { x: number; y: number; w: number; h: number } | null) {
  const msg = r ? { type: 'dock.bounds', x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h), visible: true } : { type: 'dock.bounds', x: 0, y: 0, w: 0, h: 0, visible: false };
  const key = JSON.stringify(msg);
  if (key === lastBounds) return;
  lastBounds = key;
  sendNative(msg);
}

// ---- show persistence in the embedded app --------------------------------
let autosaveReady = false;
let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleAutosave() {
  if (!EMBEDDED || !autosaveReady) return;
  // at most every 3 s (a big show with plugin states is several MB to write), always the latest
  if (autosaveTimer) return;
  autosaveTimer = setTimeout(() => {
    autosaveTimer = null;
    sendNative({ type: 'show.autosave', name: useConsole.getState().showName, text: serializeShow(stateOnly(useConsole.getState())) });
  }, 3000);
}

/** Inside the Merge app: connect to our own engine, retrying until it answers. */
export function startEmbedded() {
  if (!EMBEDDED) return;
  useNative.setState({ url: EMBEDDED_URL });
  window.addEventListener('error', (e) => uiLog(`error: ${e.message} (${e.filename}:${e.lineno})`));
  window.addEventListener('unhandledrejection', (e) => uiLog(`unhandled: ${e.reason}`));
  const attempt = () => {
    if (useNative.getState().status === 'connected') return;
    connectNative(EMBEDDED_URL).catch(() => setTimeout(attempt, 1000));
  };
  attempt();
  useConsole.subscribe(scheduleAutosave);
  // reconnect if the link ever drops
  useNative.subscribe((st, prev) => {
    if (prev.status === 'connected' && st.status !== 'connected') setTimeout(attempt, 1000);
  });
}

export function connectNative(url = useNative.getState().url): Promise<void> {
  disconnectNative();
  useNative.setState({ status: 'connecting', url, error: undefined, inserts: {} });
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(url);
    ws = sock;
    sock.onopen = () => {
      startTracing();
      uiLog(`connected (${since()})`);
      useNative.setState({ status: 'connected' });
      // app start: the loading screen offers the shows to open (it opens the chosen one)
      if (EMBEDDED && !autosaveReady) sendNative({ type: 'show.recent' });
      if (EMBEDDED) {
        // strip presets live in the app's library file (the web view's storage isn't kept reliably)
        setPresetStorage((text) => sendNative({ type: 'show.presets.save', text }));
        sendNative({ type: 'show.presets.load' });
        // control surfaces belong to this computer: their setup lives with the engine too
        setSurfaceSaver((text) => sendNative({ type: 'show.surfaces.save', text }));
        sendNative({ type: 'show.surfaces.load' });
        sendNative({ type: 'osc.get' });
        sendNative({ type: 'remote.get' });
        startBoothFeed();
        sendNative({ type: 'soak.status' }); // a soak run that was going when Merge quit carries on
      }
      attachNative(sendNative); // MIDI for surfaces goes through the engine
      lastPlanJson = '';
      schedulePlan();
      engineState.clear();
      const offPlan = useConsole.subscribe(schedulePlan);
      // (plugin states go out with each plan in schedulePlan, so a new slot exists in the engine first)
      // the engine runs the transport: send it the console's, take the playhead back
      const browserPlayhead = services.playhead;
      services.playhead = nativePlayhead;
      const cur = stateOnly(useConsole.getState());
      enginePos = { pos: cur.transport.position, run: false, at: performance.now() };
      sendTransport({ ...cur, transport: { ...cur.transport, playing: false, recording: false } }, cur.transport.position);
      if (cur.transport.playing || cur.transport.recording) useConsole.getState().update((x) => ({ transport: { ...x.transport, playing: false, recording: false } }));
      peaksAsked.clear();
      askPeaks(cur);
      const offTransport = useConsole.subscribe((st, prev) => {
        onTransportChange(st, prev);
        if (st.clips !== prev.clips) askPeaks(st);
      });
      unsubscribe = () => {
        offPlan();
        offTransport();
        services.playhead = browserPlayhead;
      };
      resolve();
    };
    sock.onmessage = (e) => {
      if (ws !== sock) return;
      try {
        const m = JSON.parse(e.data);
        if (EMBEDDED && m?.type && !seenTypes.has(m.type)) {
          seenTypes.add(m.type);
          uiLog(`first "${m.type}" message (${Math.round(String(e.data).length / 1024)} KB, ${since()})`);
        }
        if (m?.type === 'chunk') {
          const whole = takeChunk(m);
          if (whole !== null) {
            const tp = performance.now();
            const inner = JSON.parse(whole);
            onMessage(inner);
            uiLog(`"${inner?.type}" in ${m.n} pieces (${Math.round(whole.length / 1024)} KB) handled in ${Math.round(performance.now() - tp)} ms (${since()})`);
          }
        } else onMessage(m);
      } catch (err) {
        console.error('Bad engine message', err);
      }
    };
    sock.onerror = () => {
      useNative.setState({ status: 'error', error: `Can't reach the engine at ${url}. Is Merge Engine running?` });
      reject(new Error('connect failed'));
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      unsubscribe?.();
      unsubscribe = null;
      meters = new Map();
      attachNative(null);
      setNativePlugins([]);
      useNative.setState((st) => ({ status: st.status === 'error' ? 'error' : 'off', inserts: {}, perf: undefined }));
    };
  });
}

export function disconnectNative() {
  const sock = ws;
  ws = null;
  unsubscribe?.();
  unsubscribe = null;
  sock?.close();
  meters = new Map();
  if (useNative.getState().status !== 'off') useNative.setState({ status: 'off', inserts: {}, perf: undefined });
}

// ---- a show opened on another computer: its audio files and plugins -------------
/** Opening a show: start the engine on the audio device it was last run on (if that's not the
 *  one running now). Sent before the show's plan, so its plugins load at that device's rate. */
function applyShowDevice(show: ConsoleState) {
  const want = show.audioDevice;
  if (!EMBEDDED || !want?.outputDevice) return;
  const cur = useNative.getState().device;
  const same = cur && !cur.virtual && cur.deviceType === want.deviceType && cur.inputDevice === want.inputDevice && cur.outputDevice === want.outputDevice
    && cur.sampleRate === want.sampleRate && cur.bufferSize === want.bufferSize && (cur.masterClock || undefined) === (want.masterClock || undefined);
  useNative.setState((st) => ({ splash: st.splash && { ...st.splash, wantedDevice: want.outputDevice } }));
  if (same) return;
  uiLog(`show's audio device: ${want.inputDevice ?? '-'} -> ${want.outputDevice} at ${want.sampleRate} Hz / ${want.bufferSize}`);
  sendNative({ type: 'device.set', ...want });
}

/** The engineer changed the audio device (settings): the open show remembers the new one. */
let userChoseDevice = false;
export function noteUserDeviceChange() {
  userChoseDevice = true;
}

/** The loading screen's choices at app start. */
export function openLastSession() {
  sendNative({ type: 'show.loadAutosave' });
}
export function openRecentShow(path: string) {
  sendNative({ type: 'show.openPath', path });
}
export function openShowDialog() {
  sendNative({ type: 'show.open' });
}
export function startNewShow() {
  useConsole.getState().loadShow(emptyShow());
  useNative.setState({ showPath: undefined });
  afterShowOpened();
  if (!autosaveReady) {
    autosaveReady = true;
    schedulePlan(); // a show is chosen: its mix goes to the engine now (it was held back until here)
    applyCrashedPlugin(true);
  }
}

function afterShowOpened() {
  missingSlots.clear();
  const files = clipFiles(useConsole.getState());
  // the loading screen while the show comes up (app start, or a show opened later)
  if (EMBEDDED) useNative.setState((st) => ({ splash: { phase: 'load', showReady: true, wantedDevice: st.splash?.wantedDevice, media: files.length ? 'checking' : 'none' } }));
  useNative.setState({ missingMedia: undefined, missingPlugins: undefined });
  if (files.length) sendNative({ type: 'media.check', files, showPath: useNative.getState().showPath });
  reportMissingPlugins();
}
/** Slots the engine tried to load and reported as not installed. The banner comes from these
 *  alone - never from comparing the show with a plugin list that may still be loading - and only
 *  once loading has finished, so a plugin that's simply slow to load is never called missing. */
const missingSlots = new Set<string>();
let missingTimer: ReturnType<typeof setTimeout> | null = null;
function reportMissingPlugins() {
  if (missingTimer) clearTimeout(missingTimer);
  missingTimer = setTimeout(() => {
    missingTimer = null;
    if (useNative.getState().pluginLoad) return reportMissingPlugins(); // still loading: wait for the end
    const s = useConsole.getState();
    const list = [
      ...s.channels.flatMap((c) => c.inserts.map((i) => ({ i, strip: c.name }))),
      ...s.buses.flatMap((b) => b.inserts.map((i) => ({ i, strip: b.name }))),
      ...s.main.inserts.map((i) => ({ i, strip: 'Main LR' })),
    ]
      .filter(({ i }) => missingSlots.has(i.id) && !i.offline)
      .map(({ i, strip }) => ({ name: i.pluginName || i.pluginId, strip, slotId: i.id }));
    useNative.setState({ missingPlugins: list.length ? describeMissing(list) : undefined });
    if (list.length) uiLog(`plugins not on this computer: ${describeMissing(list)}`);
  }, 1500);
}
/** Look for the show's missing audio in a folder the engineer picks. */
export function relinkMedia() {
  const files = useNative.getState().missingMedia;
  if (files?.length) sendNative({ type: 'media.relink', files });
}

/** Save a support bundle (the engine asks where): logs, system, plugins, the show, and the console's view. */
export function saveDiagnostics() {
  const n = useNative.getState();
  const text = JSON.stringify({ version: __MERGE_VERSION__, perf: n.perf, device: n.device, notice: n.notice, inserts: Object.fromEntries(Object.entries(n.inserts).filter(([, v]) => v.error).map(([k, v]) => [k, v.error])) }, null, 1);
  sendNative({ type: 'diag.save', text });
}
