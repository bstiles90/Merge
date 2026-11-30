// Undo / redo for the mix (50 levels).
//
// Every change to the show is recorded, except live-only state (transport, monitoring, selection,
// pages, keys held, emergency modes) and what the engine reports back (plugin settings blobs).
// Changes that follow each other quickly (a fader drag, a scene fade, typing a name) become one step.

import { stateOnly, useConsole } from './store';
import type { ConsoleState } from './types';

export const HISTORY_LEVELS = 50;
/** changes closer together than this are one undo step */
const MERGE_MS = 600;

/** state that's not part of the mix: never recorded, never restored */
const LIVE_KEYS = new Set<keyof ConsoleState>([
  'transport',
  'monitor',
  'talkback',
  'selected',
  'currentLayer',
  'currentLayerB',
  'focusBank',
  'bankLayout',
  'keyStates',
  'macrosRunning',
  'pluginsBypassed',
  'safeMode',
  'locked',
]);

type Doc = Partial<ConsoleState>;

function docOf(s: ConsoleState): Doc {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(s) as (keyof ConsoleState)[]) if (!LIVE_KEYS.has(k)) out[k] = s[k];
  return out as Doc;
}
function docChanged(a: Doc, b: Doc): boolean {
  for (const k of Object.keys(b) as (keyof ConsoleState)[]) if (a[k] !== b[k]) return true;
  return false;
}

let past: Doc[] = [];
let future: Doc[] = [];
let current: Doc | null = null;
let lastAt = 0;
let quiet = 0; // >0: changes aren't recorded (engine echoes, undo itself, loading a show)
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Run `fn` without recording what it changes (it becomes part of the current step). */
export function withoutHistory<T>(fn: () => T): T {
  quiet++;
  try {
    return fn();
  } finally {
    quiet--;
    current = docOf(stateOnly(useConsole.getState()));
  }
}

/** Forget everything (a show was opened). */
export function clearHistory() {
  past = [];
  future = [];
  current = docOf(stateOnly(useConsole.getState()));
  lastAt = 0;
  emit();
}

export const canUndo = () => past.length > 0;
export const canRedo = () => future.length > 0;
export function onHistoryChange(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function restore(doc: Doc) {
  withoutHistory(() => useConsole.setState(doc as Partial<ConsoleState>));
  lastAt = 0; // the next change starts a new step
  emit();
}

export function undo(): boolean {
  const prev = past.pop();
  if (!prev || !current) return false;
  future.push(current);
  restore(prev);
  return true;
}

export function redo(): boolean {
  const next = future.pop();
  if (!next || !current) return false;
  past.push(current);
  restore(next);
  return true;
}

let installed = false;
/** Start recording (once). `now` is for tests. */
export function installHistory(now: () => number = () => Date.now()) {
  if (installed) return;
  installed = true;
  current = docOf(stateOnly(useConsole.getState()));
  // opening a show starts a fresh history
  const load = useConsole.getState().loadShow;
  useConsole.setState({
    loadShow: (show) => {
      withoutHistory(() => load(show));
      clearHistory();
    },
  });
  useConsole.subscribe((st) => {
    const doc = docOf(stateOnly(st));
    if (!current) {
      current = doc;
      return;
    }
    if (!docChanged(current, doc)) return;
    if (quiet > 0) {
      current = doc;
      return;
    }
    const t = now();
    // a burst of changes is one step: keep the state from before the burst
    if (t - lastAt > MERGE_MS || !past.length) {
      past.push(current);
      if (past.length > HISTORY_LEVELS) past.shift();
    }
    lastAt = t;
    future = [];
    current = doc;
    emit();
  });
}
