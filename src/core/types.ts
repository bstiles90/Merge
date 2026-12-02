// Core console data model. This is pure data (serialisable to a show file) and is
// deliberately independent of the audio engine so it can be shared with a native
// engine later.

export type ChannelId = string;
export type BusId = string;
export type DcaId = string;
export type MuteGroupId = string;

export type SourceKind = 'none' | 'tone' | 'noise' | 'speech' | 'input' | 'playback';

export interface SourceConfig {
  kind: SourceKind;
  /** tone frequency */
  freq: number;
  /** live input: device id + channel index on that device */
  deviceId?: string;
  deviceChannel?: number;
  /** stereo channels: the right input (defaults to the one after deviceChannel) */
  deviceChannelR?: number;
}

/** A plugin instance in an insert slot. `pluginId` refers to the plugin registry. */
export interface InsertSlot {
  id: string;
  pluginId: string;
  bypass: boolean;
  params: Record<string, number>;
  /** display name, so a show still reads sensibly on a machine without the plugin */
  pluginName?: string;
  /** opaque plugin state (base64) from a natively hosted plugin, restored on load */
  state?: string;
  /** scene recall leaves this plugin (and its settings) as it is */
  recallSafe?: boolean;
  /** switched off: kept in the show with its settings, but not loaded (e.g. it crashed Merge) */
  offline?: boolean;
  /** sidechain key: the strip ("ch3", "bus2") feeding the plugin's sidechain input, after its
   *  rack and fader (post, the default when unset), before its fader (post: false), or before its
   *  plugins (input: this plugin then doesn't wait for that rack) */
  sidechain?: { source: string; post?: boolean; input?: boolean };
}

/** What a strip's recall safe can protect (LV1-style), down to individual plugin slots. */
export type SafePart = 'input' | 'fader' | 'mute' | 'pan' | 'sends' | 'routing' | 'groups' | 'inserts' | 'name';
export type SafeSet = Partial<Record<SafePart, boolean>>;

/** Where a send taps the channel:
 *  input = after gain only (before delay and every plugin)
 *  pre   = pre-fader, after the rack (or after a chosen plugin: tapAfter)
 *  post  = after the rack and the fader
 *  psp   = post-fader and post-pan */
export type SendTap = 'input' | 'pre' | 'post' | 'psp';

export interface Send {
  on: boolean;
  levelDb: number;
  /** true for input/pre taps (kept in step with `tap` for older code and shows) */
  pre: boolean;
  tap?: SendTap;
  /** pre tap only: the insert slot id the tap comes after (missing = after the whole rack) */
  tapAfter?: string;
}

export interface Channel {
  id: ChannelId;
  name: string;
  color: string;
  source: SourceConfig;
  gainDb: number;
  phaseInvert: boolean;
  delayMs: number;
  inserts: InsertSlot[];
  /** the whole plugin rack bypassed (each plugin keeps its own bypass for when it comes back) */
  rackBypass?: boolean;
  pan: number; // -1..1 (balance on a stereo channel)
  /** stereo channel: two inputs (L/R) through the whole strip; pan works as balance */
  stereo?: boolean;
  faderDb: number;
  mute: boolean;
  solo: boolean;
  mainAssign: boolean;
  /** output assignment to buses (groups): follows the fader and pan, no send level */
  routes?: BusId[];
  sends: Record<BusId, Send>;
  dcas: DcaId[];
  muteGroups: MuteGroupId[];
  recArm: boolean;
  /** live = source, playback = recorded track (virtual soundcheck) */
  inputMode: 'live' | 'playback';
  /** whole strip safe from scene recalls */
  recallSafe: boolean;
  /** parts of the strip safe from scene recalls */
  safe?: SafeSet;
  /** direct out (an interface output patched from this channel in the output patch): taken after
   *  gain before the plugins ('input'), after the plugins before the fader ('pre', the default),
   *  or after the fader and mute ('post') */
  directTap?: DirectTap;
  /** line check: the level this channel should reach going into its plugins (the 90th percentile
   *  of 400 ms RMS while it plays, after gain, dBFS), learned from an approved check or service */
  lineCheckTargetDb?: number;
  /** Intelligence: the group this channel counts in (vocals, drums, bass, guitars, keys, synths),
   *  or 'none'; missing = from the bus it feeds or its name */
  intelGroup?: string;
}

export type DirectTap = 'input' | 'pre' | 'post';

export type BusType = 'aux' | 'mixminus';
export interface Bus {
  id: BusId;
  name: string;
  color: string;
  type: BusType;
  /** for mix-minus: channel removed from the main-mix feed */
  mixMinusExclude?: ChannelId;
  faderDb: number;
  mute: boolean;
  solo: boolean;
  delayMs: number;
  inserts: InsertSlot[];
  /** the whole plugin rack bypassed */
  rackBypass?: boolean;
  muteGroups: MuteGroupId[];
  /** DCAs this bus belongs to (any strip can be in a DCA: channels, groups, auxes, FX returns) */
  dcas?: DcaId[];
  recallSafe: boolean;
  safe?: SafeSet;
  /** where the bus goes after its fader: Main LR, another bus, or nowhere (physical outputs only) */
  output?: 'main' | 'none' | BusId;
  /** sends to other buses (e.g. a vocal group into the vocal reverbs): pre (after the rack) or post fader */
  sends?: Record<BusId, Send>;
  /** only created buses appear in routing / sends / outputs (48 slots are available) */
  created?: boolean;
  /** what the bus is for (label + defaults when it's created): group, aux, FX return */
  role?: BusRole;
}

export type BusRole = 'group' | 'aux' | 'fx';

export interface Main {
  faderDb: number;
  mute: boolean;
  delayMs: number;
  inserts: InsertSlot[];
  /** the whole plugin rack bypassed */
  rackBypass?: boolean;
}

export interface Dca {
  id: DcaId;
  name: string;
  color: string;
  faderDb: number;
  mute: boolean;
}

export interface MuteGroup {
  id: MuteGroupId;
  name: string;
  active: boolean;
}

export type StripRef =
  | { kind: 'channel'; id: ChannelId }
  | { kind: 'bus'; id: BusId }
  | { kind: 'dca'; id: DcaId }
  | { kind: 'main' };

export interface Layer {
  id: string;
  name: string;
  color?: string;
  slots: (StripRef | null)[];
}

/** A call into the action registry, e.g. { type: 'muteGroup.toggle', args: { id: 'mg1' } } */
export interface ActionCall {
  type: string;
  args: Record<string, string | number | boolean>;
}

/** One step of a macro. Fader moves run alongside the next steps unless `wait` is set. */
export type MacroStep =
  | { kind: 'action'; call: ActionCall }
  | { kind: 'fade'; target: StripRef; db: number; sec: number; wait?: boolean }
  | { kind: 'wait'; sec: number };

/** A user macro: a named, timed sequence (like a ProPresenter macro), run from a user key. */
export interface Macro {
  id: string;
  name: string;
  color: string;
  steps: MacroStep[];
}

export interface UserKey {
  id: string;
  label: string;
  color: string;
  /** latch: press toggles / fires. momentary: press fires, release fires again (undo). */
  mode: 'latch' | 'momentary';
  actions: ActionCall[];
  hotkey?: string; // e.g. "F13", "Shift+1"
  midi?: { status: number; data1: number }; // note-on / cc learn
}

export interface MidiFaderMap {
  target: StripRef;
  status: number; // 0xB0 | ch
  data1: number; // CC number
}

export interface MonitorState {
  source: 'main' | BusId;
  levelDb: number;
  dim: boolean;
  dimDb: number;
  /** solo mode: PFL is pre-fader, AFL post-fader */
  soloMode: 'pfl' | 'afl';
}

/** What feeds a physical output channel. */
export interface OutputSource {
  /** Main, monitor, a bus, or a channel id (its direct out; a mono channel gives the same on L and R) */
  src: 'main' | 'monitor' | BusId | ChannelId;
  side: 0 | 1; // L / R
}

export interface IoState {
  /** audio interface for outputs (Dante Virtual Soundcard, SoundGrid driver, CoreAudio/ASIO device...) */
  outputDeviceId?: string;
  /** output patch: index = physical output channel */
  outputPatch: (OutputSource | null)[];
}

export interface Talkback {
  active: boolean;
  deviceId?: string;
  deviceChannel: number;
  levelDb: number;
  destinations: BusId[];
}

export type SceneScope = {
  channels: boolean;
  buses: boolean;
  main: boolean;
  dcas: boolean;
  muteGroups: boolean;
};

export interface MixSnapshot {
  channels: Channel[];
  buses: Bus[];
  main: Main;
  dcas: Dca[];
  muteGroups: MuteGroup[];
}

export interface SavedAudioDevice {
  deviceType?: string;
  inputDevice?: string;
  outputDevice?: string;
  sampleRate?: number;
  bufferSize?: number;
  masterClock?: string;
}

export interface Scene {
  id: string;
  name: string;
  snapshot: MixSnapshot;
  /** fade time on recall (ms): faders, sends, pan and gain glide; 0 / missing = instant */
  fadeMs?: number;
  /** cue number shown in the cue list, e.g. "12" or "12.5" (missing = its position) */
  cue?: string;
  /** what happens at this cue (shown on standby, e.g. "Pastor walks up, lav on") */
  notes?: string;
  /** what this scene recalls (LV1-style scope); missing = everything */
  scope?: SceneRecallScope;
  /** recalling this scene starts line check (and leaving it stops it) */
  lineCheck?: boolean;
}

/** A scene's recall scope, stored as what's left out (so new parameters and strips are in). */
export interface SceneRecallScope {
  /** parameter groups not recalled */
  off?: SafePart[];
  /** plugin slots not recalled (0-7): the slot keeps whatever is in it now */
  pluginsOff?: number[];
  /** strips not recalled: 'ch3', 'bus2', 'dca1', 'main', 'mutes' (mute group on/off) */
  skip?: string[];
}

export interface Clip {
  id: string;
  trackId: string; // channel id, or 'pgm' for program record
  name: string;
  start: number; // seconds on timeline
  offset: number; // seconds into the buffer
  duration: number;
  bufferId: string;
  channels: number;
  /** native engine: the audio file on disk (recordings, imported multitracks); the engine plays it */
  file?: string;
}

export interface Marker {
  id: string;
  time: number;
  label: string;
}

export interface TransportState {
  playing: boolean;
  recording: boolean;
  position: number; // seconds, updated when stopped/seeked
  recordProgram: boolean;
  /** loop playback (native engine; not while recording) */
  loop?: { on: boolean; start: number; end: number };
}

/** Two mono channels linked as a stereo pair. */
export interface StereoLink {
  left: ChannelId;
  right: ChannelId;
  /** which settings move together (pan and plugins never do) */
  options: { fader: boolean; mute: boolean; solo: boolean; sends: boolean; groups: boolean; input: boolean };
}

export interface ConsoleState {
  showName: string;
  channels: Channel[];
  /** stereo-linked channel pairs */
  stereoLinks: StereoLink[];
  buses: Bus[];
  main: Main;
  dcas: Dca[];
  muteGroups: MuteGroup[];
  layers: Layer[];
  /** page shown in bank A (and the only bank in single-bank view) */
  currentLayer: string;
  /** view option: one fader bank, or two independent banks (A | B) */
  bankLayout: 'single' | 'split';
  /** page shown in bank B in split view */
  currentLayerB: string;
  /** which bank page keys / Page Next/Prev / number keys act on */
  focusBank: 'A' | 'B';
  selected: StripRef | null;
  userKeys: UserKey[];
  /** keys currently in the "on" state (latch LED / momentary held) */
  keyStates: Record<string, boolean>;
  scenes: Scene[];
  currentScene: string | null;
  sceneScope: SceneScope;
  monitor: MonitorState;
  io: IoState;
  talkback: Talkback;
  midiFaders: MidiFaderMap[];
  clips: Clip[];
  markers: Marker[];
  /** multitrack import: file name (without numbering) → channel name, as the engineer confirmed it */
  multitrackNames?: Record<string, string>;
  transport: TransportState;
  /** program loudness target (integrated LUFS) for the meter and, later, auto-mastering */
  loudnessTarget: number;
  /** delivery spec for the program true peak (dBTP); the TP meter warns above it */
  truePeakCeiling: number;
  /** meters turn from green to yellow here (dBFS): -10 like Waves LV1, -18 like dLive / Wing / M32 / CL */
  meterYellowDb?: number;
  /** show channels nobody has set up (default name, no input, no plugins) in routing, scenes and
   *  recall safes; off by default, so only the channels in use are listed */
  showUnusedChannels?: boolean;
  /** where channel meters read: 0 before gain (raw input), 1 after gain (before plugins, the
   *  default), 2 after plugins (before the fader), 3 after the fader */
  meterPoint?: 0 | 1 | 2 | 3;
  /** user macros (timed multi-step sequences) */
  macros?: Macro[];
  /** macros running right now (not saved) */
  macrosRunning?: string[];
  /** emergency: every plugin bypassed (session only, not saved; each plugin keeps its own bypass) */
  pluginsBypassed?: boolean;
  /** line check running (session only): a key, OSC (/merge/linecheck), a scene or the panel turns it on */
  lineCheckOn?: boolean;
  /** Intelligence: the Sound Profile from the Lab that the balance mover aims at (kept with the show) */
  intelProfile?: import('../intelligence/balance').SoundProfile;
  /** Intelligence: off, watch (shows the moves it would make) or ride (makes them) — session only */
  intelMode?: 'off' | 'watch' | 'ride';
  /** Intelligence: its own fader offsets (dB) per channel, on top of the faders and DCAs — session only */
  intelOffsets?: Record<string, number>;
  /** the audio device this show was last run on: opening the show starts the engine on it again */
  audioDevice?: SavedAudioDevice;
  /** how line check listens: 'band' (every channel at once while the band plays) or 'single' (one source at a time) */
  lineCheckStyle?: 'band' | 'single';
  /** safe mode: no plugins loaded at all; the show keeps them and their settings (session only) */
  safeMode?: boolean;
  /** console lock: the screen, keys, MIDI and surfaces do nothing until unlocked (session only) */
  locked?: boolean;
}
