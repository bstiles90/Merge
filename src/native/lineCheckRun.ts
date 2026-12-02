// Line check, running: listens to each channel's level before gain (sent with the meters),
// sets a channel's gain (and moves it in every scene) the moment it's done, and starts / stops with a scene marked
// "starts line check". The logic itself is in core/lineCheck.ts.

import { create } from 'zustand';
import { LineCheck, type LcChannelInfo, type LcChannelState } from '../core/lineCheck';
import { useConsole } from '../core/store';
import type { Channel } from '../core/types';
import { setGainEverywhere } from '../core/channels';
import { onInputLevels } from './bridge';

export const useLineCheck = create<{ mode: 'check' | 'learn' | null; byScene?: string; tick: number; doneCount: number }>(() => ({ mode: null, tick: 0, doneCount: 0 }));

let lc: LineCheck | null = null;
let unsubscribe: (() => void) | null = null;
let lastAt = 0;
let lastTick = 0;

const info = (c: Channel): LcChannelInfo => ({ id: c.id, gainDb: c.gainDb, targetDb: c.lineCheckTargetDb });

function onFrame(levels: [number, number][]) {
  if (!lc) return;
  const now = performance.now();
  const dt = lastAt ? Math.min(200, Math.max(1, now - lastAt)) : 33;
  lastAt = now;
  const frame: Record<string, { peak: number; rms: number }> = {};
  levels.forEach(([peak, rms], i) => (frame[`ch${i + 1}`] = { peak, rms }));
  const st = useConsole.getState();
  const done = lc.addFrame(frame, dt, st.channels.map(info));
  // the gain, here and in every scene (so no recall brings back last week's)
  for (const d of done) st.update((x) => setGainEverywhere(x, d.id, d.gainDb));
  // the panel redraws a few times a second (and at once when a channel finishes)
  if (done.length || now - lastTick > 250) {
    lastTick = now;
    useLineCheck.setState((x) => ({ tick: x.tick + 1, doneCount: x.doneCount + done.length }));
  }
}

export function startLineCheck(mode: 'check' | 'learn', byScene?: string) {
  stopLineCheck();
  lc = new LineCheck(mode);
  lastAt = 0;
  unsubscribe = onInputLevels(onFrame);
  useLineCheck.setState({ mode, byScene, doneCount: 0, tick: 0 });
}

export function stopLineCheck() {
  unsubscribe?.();
  unsubscribe = null;
  lc = null;
  useLineCheck.setState({ mode: null, byScene: undefined });
}

export const lineCheckStatus = (c: Channel): LcChannelState | undefined => lc?.status(info(c));

/** Check one channel again: forget what was heard (its gain stays until the new result). */
export function recheckChannel(id: string) {
  lc?.reset(id);
  useLineCheck.setState((x) => ({ tick: x.tick + 1 }));
}

/** Learn: store each channel's learned level as its target. Returns how many were saved. */
export function saveLearnedTargets(): number {
  if (!lc || useLineCheck.getState().mode !== 'learn') return 0;
  const st = useConsole.getState();
  let n = 0;
  for (const c of st.channels) {
    const r = lc.status(info(c));
    if (r.learnedDb !== undefined) {
      st.updateChannel(c.id, { lineCheckTargetDb: r.learnedDb });
      n++;
    }
  }
  return n;
}

// a scene marked "starts line check": recalling it starts the check, recalling another stops it
useConsole.subscribe((s, prev) => {
  if (s.currentScene === prev.currentScene) return;
  const scene = s.scenes.find((x) => x.id === s.currentScene);
  const lcState = useLineCheck.getState();
  if (scene?.lineCheck) {
    if (lcState.mode !== 'check') startLineCheck('check', scene.id);
  } else if (lcState.mode === 'check' && lcState.byScene) stopLineCheck();
});
