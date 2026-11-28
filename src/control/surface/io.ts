// MIDI in and out for surfaces: through the native engine (the Mac/Windows app: USB and network
// MIDI), or Web MIDI when the console runs in a browser on its own.

import { create } from 'zustand';

export interface NetMidiStatus {
  available: boolean;
  /** macOS: the system's network session; otherwise Merge's own RTP-MIDI session */
  system: boolean;
  bonjour: boolean;
  enabled: boolean;
  name?: string;
  port?: number;
  /** the MIDI port the session appears as */
  portName?: string;
  peers: { name: string; address: string; port: number; connected: boolean }[];
}

interface MidiIoState {
  backend: 'none' | 'native' | 'web';
  inputs: string[];
  outputs: string[];
  /** ports actually open now */
  open: { inputs: string[]; outputs: string[] };
  net?: NetMidiStatus;
  webError?: string;
}

export const useMidiIo = create<MidiIoState>(() => ({ backend: 'none', inputs: [], outputs: [], open: { inputs: [], outputs: [] } }));

type Listener = (port: string, msg: number[]) => void;
const listeners = new Set<Listener>();
export function onMidiIn(fn: Listener) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export function receiveMidi(port: string, msgs: number[][]) {
  for (const m of msgs) for (const l of listeners) l(port, m);
}

// ---- native (set by the bridge when the engine is connected)
let nativeSend: ((msg: object) => void) | null = null;
let wanted: { inputs: string[]; outputs: string[] } = { inputs: [], outputs: [] };

export function attachNative(send: ((msg: object) => void) | null) {
  nativeSend = send;
  if (send) {
    useMidiIo.setState({ backend: 'native' });
    // MIDI wakes up only when there are surfaces (or the setup page asks for the device list)
    if (wanted.inputs.length || wanted.outputs.length) {
      send({ type: 'midi.use', ...wanted });
      send({ type: 'midi.list' });
    }
  } else if (useMidiIo.getState().backend === 'native') {
    useMidiIo.setState({ backend: 'none', inputs: [], outputs: [], open: { inputs: [], outputs: [] }, net: undefined });
  }
}
export function nativeDevices(m: { inputs: string[]; outputs: string[]; open?: { inputs: string[]; outputs: string[] } }) {
  useMidiIo.setState({ inputs: m.inputs ?? [], outputs: m.outputs ?? [], open: m.open ?? { inputs: [], outputs: [] } });
}
export function nativeNetStatus(m: NetMidiStatus) {
  useMidiIo.setState({ net: { ...m, peers: m.peers ?? [] } });
}

// ---- Web MIDI (browser)
let web: MIDIAccess | null = null;
export async function enableWebMidi() {
  if (web || nativeSend) return;
  if (typeof navigator === 'undefined' || !('requestMIDIAccess' in navigator)) {
    useMidiIo.setState({ webError: 'This browser has no Web MIDI (use Chrome or Edge, or the Merge app).' });
    return;
  }
  try {
    web = await navigator.requestMIDIAccess({ sysex: true });
  } catch (e) {
    useMidiIo.setState({ webError: `MIDI access refused: ${e}` });
    return;
  }
  const refresh = () => {
    const ins = [...web!.inputs.values()];
    ins.forEach((i) => {
      i.onmidimessage = wanted.inputs.includes(i.name ?? '') ? (e) => e.data && receiveMidi(i.name ?? '', [[...e.data]]) : null;
    });
    useMidiIo.setState({
      backend: 'web',
      inputs: ins.map((i) => i.name ?? i.id),
      outputs: [...web!.outputs.values()].map((o) => o.name ?? o.id),
      open: { inputs: ins.filter((i) => wanted.inputs.includes(i.name ?? '')).map((i) => i.name ?? ''), outputs: wanted.outputs },
    });
  };
  web.onstatechange = refresh;
  webRefresh = refresh;
  refresh();
}
let webRefresh: (() => void) | null = null;

/** Open exactly these ports (by name). */
export function useMidiPorts(inputs: string[], outputs: string[]) {
  wanted = { inputs: [...new Set(inputs)].filter(Boolean), outputs: [...new Set(outputs)].filter(Boolean) };
  if (nativeSend) nativeSend({ type: 'midi.use', ...wanted });
  else webRefresh?.();
}

/** Ask the engine for its MIDI devices and network session (the setup page). */
export function requestMidiList() {
  nativeSend?.({ type: 'midi.list' });
}

export function midiSend(port: string, msgs: number[][]) {
  if (!msgs.length || !port) return;
  if (nativeSend) nativeSend({ type: 'midi.out', port, msgs });
  else if (web) {
    for (const o of web.outputs.values())
      if ((o.name ?? o.id) === port) {
        for (const m of msgs) {
          try {
            o.send(m);
          } catch {
            /* malformed / sysex not allowed */
          }
        }
      }
  }
}

export function setNetworkMidi(enabled: boolean, name: string) {
  nativeSend?.({ type: 'netmidi.set', enabled, name });
}
export function connectNetworkMidi(host: string, port: number) {
  nativeSend?.({ type: 'netmidi.connect', host, port });
}
export function disconnectNetworkMidi(address: string) {
  nativeSend?.({ type: 'netmidi.disconnect', address });
}

// ---- surface setup file (kept by the engine per computer; the bridge relays it)
let settingsHandler: ((text: string | null) => void) | null = null;
let pendingSettings: string | null | undefined;
export function receiveSurfaceSettings(text: string | null) {
  if (settingsHandler) settingsHandler(text);
  else pendingSettings = text;
}
export function onSurfaceSettings(fn: (text: string | null) => void) {
  settingsHandler = fn;
  if (pendingSettings !== undefined) fn(pendingSettings);
}
let saver: ((text: string) => void) | null = null;
export function setSurfaceSaver(fn: ((text: string) => void) | null) {
  saver = fn;
}
export const surfaceSaver = () => saver;
