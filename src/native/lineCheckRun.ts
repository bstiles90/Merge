// Line check, running. It follows the session switch `lineCheckOn`, which anything can flip with
// no one at the computer: a user key (Stream Deck / MIDI / control surface), OSC from any machine
// (/merge/linecheck 1, or /merge/cue to a scene marked "starts line check"), or the panel.
// It listens to each channel's level before gain (sent with the meters) and sets a channel's gain
// the moment it's done (scenes never recall gain). Unattended, it must never run into the service:
// recalling any other scene stops it, and so do 10 minutes with no channel finishing.
// The logic itself is in core/lineCheck.ts.

import { create } from 'zustand';
import { LineCheck, type LcChannelInfo, type LcChannelState } from '../core/lineCheck';
import { useConsole } from '../core/store';
import type { Channel } from '../core/types';
import { onInputLevels, useNative } from './bridge';

/** with no channel finishing for this long, line check stops by itself */
export const IDLE_STOP_MS = 10 * 60 * 1000;

export const useLineCheck = create<{ mode: 'check' | 'learn' | null; tick: number; doneCount: number }>(() => ({ mode: null, tick: 0, doneCount: 0 }));

let lc: LineCheck | null = null;
let unsubscribe: (() => void) | null = null;
let lastAt = 0;
let lastTick = 0;
let lastProgress = 0;

/** the other side of a stereo-linked pair (the pair gets one gain) */
const partnerOf = (id: string) => {
  const l = useConsole.getState().stereoLinks.find((x) => x.left === id || x.right === id);
  return l ? (l.left === id ? l.right : l.left) : undefined;
};
/** Line check only ever sets channels fed by an interface input (or playing back a recording, in
 *  virtual soundcheck): never buses, test sources or channels with nothing patched */
export const checkable = (c: Channel) => c.inputMode === 'playback' || c.source.kind === 'input';
const info = (c: Channel): LcChannelInfo => ({ id: c.id, gainDb: c.gainDb, targetDb: c.lineCheckTargetDb, linkedWith: partnerOf(c.id) });

function onFrame(levels: [number, number][]) {
  if (!lc) return;
  const now = performance.now();
  const dt = lastAt ? Math.min(200, Math.max(1, now - lastAt)) : 33;
  lastAt = now;
  const frame: Record<string, { peak: number; rms: number }> = {};
  levels.forEach(([peak, rms], i) => (frame[`ch${i + 1}`] = { peak, rms }));
  const st = useConsole.getState();
  const done = lc.addFrame(frame, dt, st.channels.filter(checkable).map(info));
  // scenes never recall gain, so setting it here is all it takes
  for (const d of done) st.updateChannel(d.id, { gainDb: d.gainDb });
  if (done.length) lastProgress = now;
  if (lc.mode === 'check' && now - lastProgress > IDLE_STOP_MS) {
    useConsole.setState({ lineCheckOn: false });
    useNative.setState({ notice: 'Line check stopped by itself: no channel was checked for 10 minutes' });
    return;
  }
  // the panel redraws a few times a second (and at once when a channel finishes)
  if (done.length || now - lastTick > 250) {
    lastTick = now;
    useLineCheck.setState((x) => ({ tick: x.tick + 1, doneCount: x.doneCount + done.length }));
  }
}

function run(mode: 'check' | 'learn') {
  halt();
  lc = new LineCheck(mode, { style: useConsole.getState().lineCheckStyle ?? 'band' });
  lastAt = 0;
  lastProgress = performance.now();
  unsubscribe = onInputLevels(onFrame);
  useLineCheck.setState({ mode, doneCount: 0, tick: 0 });
}

function halt() {
  unsubscribe?.();
  unsubscribe = null;
  lc = null;
  useLineCheck.setState({ mode: null });
}

/** Turn line check on / off (the same switch a key, OSC or a scene flips). */
export const setLineCheck = (on: boolean) => useConsole.setState({ lineCheckOn: on });

/** Learn targets (from the panel only). */
export function startLearning() {
  useConsole.setState({ lineCheckOn: false });
  run('learn');
}
export function stopLearning() {
  if (lc?.mode === 'learn') halt();
}

export const lineCheckStatus = (c: Channel): LcChannelState | undefined => lc?.status(info(c));

/** Check one channel again: forget what was heard (its gain stays until the new result). */
export function recheckChannel(id: string) {
  lc?.reset(id);
  const partner = partnerOf(id); // a linked pair is checked again together
  if (partner) lc?.reset(partner);
  useLineCheck.setState((x) => ({ tick: x.tick + 1 }));
}

/** Learn: store each channel's learned level as its target. Returns how many were saved. */
export function saveLearnedTargets(): number {
  if (!lc || lc.mode !== 'learn') return 0;
  const st = useConsole.getState();
  let n = 0;
  for (const c of st.channels.filter(checkable)) {
    const r = lc.status(info(c));
    if (r.learnedDb !== undefined) {
      st.updateChannel(c.id, { lineCheckTargetDb: r.learnedDb });
      n++;
    }
  }
  return n;
}

useConsole.subscribe((s, prev) => {
  // a scene marked "starts line check" turns it on; recalling any other scene turns it off
  if (s.currentScene !== prev.currentScene) {
    const scene = s.scenes.find((x) => x.id === s.currentScene);
    if (!!scene?.lineCheck !== !!s.lineCheckOn) useConsole.setState({ lineCheckOn: !!scene?.lineCheck });
    return;
  }
  // the switch itself
  if (!!s.lineCheckOn !== !!prev.lineCheckOn) {
    if (s.lineCheckOn) run('check');
    else if (lc?.mode === 'check') halt();
  }
});
