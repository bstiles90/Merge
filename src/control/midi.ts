// Generic MIDI control: user keys from notes/CCs, faders from CCs (with learn). For controllers
// without Mackie Control / HUI (nanoKONTROL, Stream Deck + MIDI plugin, X-Touch in plain MIDI mode).
// The MIDI itself comes through the surface ports (src/control/surface/io.ts): the native engine
// in the app, Web MIDI in a browser.

import { faderPosToDb, faderDbToPos } from '../core/mix';
import { useConsole } from '../core/store';
import type { StripRef } from '../core/types';
import { enableWebMidi, midiSend, useMidiIo } from './surface/io';

type Learn = { kind: 'key'; id: string } | { kind: 'fader'; target: StripRef };
let learning: Learn | null = null;
const listeners = new Set<() => void>();

export function midiStatus() {
  const io = useMidiIo.getState();
  return {
    available: io.backend !== 'none' || (typeof navigator !== 'undefined' && 'requestMIDIAccess' in navigator),
    enabled: io.backend !== 'none',
    inputs: io.open.inputs,
    learning,
  };
}
export function onMidiChange(fn: () => void) {
  listeners.add(fn);
  const off = useMidiIo.subscribe(() => fn());
  return () => {
    listeners.delete(fn);
    off();
  };
}
const emit = () => listeners.forEach((l) => l());

export function startLearn(l: Learn | null) {
  learning = l;
  emit();
}

function stripFaderDb(target: StripRef): number {
  const s = useConsole.getState();
  if (target.kind === 'channel') return s.channels.find((c) => c.id === target.id)?.faderDb ?? -Infinity;
  if (target.kind === 'bus') return s.buses.find((c) => c.id === target.id)?.faderDb ?? -Infinity;
  if (target.kind === 'dca') return s.dcas.find((c) => c.id === target.id)?.faderDb ?? -Infinity;
  return s.main.faderDb;
}

export function setStripFader(target: StripRef, db: number) {
  const s = useConsole.getState();
  if (target.kind === 'channel') s.updateChannel(target.id, { faderDb: db });
  else if (target.kind === 'bus') s.updateBus(target.id, { faderDb: db });
  else if (target.kind === 'dca') s.updateDca(target.id, { faderDb: db });
  else s.updateMain({ faderDb: db });
}

/** One MIDI message from a port that isn't a Mackie / HUI surface. */
export function handleGenericMidi(d: number[], _port?: string) {
  if (!d || d.length < 2 || d[0] >= 0xf0) return;
  const status = d[0];
  const type = status & 0xf0;
  const data1 = d[1];
  const data2 = d[2] ?? 0;
  const s = useConsole.getState();

  if (learning) {
    if (learning.kind === 'key' && (type === 0x90 || type === 0xb0) && data2 > 0) {
      s.updateKey(learning.id, { midi: { status, data1 } });
      learning = null;
      emit();
    } else if (learning.kind === 'fader' && type === 0xb0) {
      const target = learning.target;
      s.update((st) => ({
        midiFaders: [...st.midiFaders.filter((m) => JSON.stringify(m.target) !== JSON.stringify(target)), { target, status, data1 }],
      }));
      learning = null;
      emit();
    }
    return;
  }

  // user keys: note on / CC > 0 press, note off / CC 0 release (a locked console ignores all but an unlock key)
  for (const key of s.userKeys) {
    if (!key.midi || key.midi.data1 !== data1) continue;
    const kType = key.midi.status & 0xf0;
    if ((key.midi.status & 0x0f) !== (status & 0x0f)) continue;
    if (kType === 0x90 && (type === 0x90 || type === 0x80)) {
      if (type === 0x90 && data2 > 0) s.pressKey(key.id);
      else s.releaseKey(key.id);
    } else if (kType === 0xb0 && type === 0xb0) {
      if (data2 > 0) s.pressKey(key.id);
      else s.releaseKey(key.id);
    }
  }
  if (type === 0xb0 && !s.locked) for (const m of s.midiFaders) if (m.status === status && m.data1 === data1) setStripFader(m.target, faderPosToDb(data2 / 127));
}

/** Browser: ask for Web MIDI (the app's engine provides MIDI by itself). */
export async function enableMidi() {
  await enableWebMidi();
}

// feedback: learned fader positions back to motorised controllers / LED rings on generic ports
let last = '';
let genericOutputs: () => string[] = () => [];
export function setGenericOutputs(fn: () => string[]) {
  genericOutputs = fn;
  last = '';
}
useConsole.subscribe((s) => {
  const outs = genericOutputs();
  if (!outs.length || !s.midiFaders.length) return;
  const msgs = s.midiFaders.map((m) => [m.status, m.data1, Math.round(faderDbToPos(stripFaderDb(m.target)) * 127)]);
  const key = JSON.stringify(msgs) + outs.join('|');
  if (key === last) return;
  last = key;
  for (const o of outs) midiSend(o, msgs);
});
