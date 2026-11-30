// Cue list on top of scenes: what a recall will change, before it happens.

import { formatDb } from './mix';
import { applyScene } from './scenes';
import type { Bus, Channel, ConsoleState, InsertSlot, Scene, Send } from './types';

const near = (a: number, b: number) => a === b || Math.abs(a - b) < 0.05;
const db = (x: number) => formatDb(x);

function sendsChanged(a: Record<string, Send> = {}, b: Record<string, Send> = {}): number {
  let n = 0;
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[id], y = b[id];
    if (!x || !y) {
      if ((x?.on ?? false) !== (y?.on ?? false)) n++;
      continue;
    }
    if (x.on !== y.on || !near(x.levelDb, y.levelDb) || x.tap !== y.tap) n++;
  }
  return n;
}
function rackChanged(a: InsertSlot[], b: InsertSlot[]): string | null {
  if (a.length !== b.length || a.some((x, i) => x.id !== b[i].id)) return 'plugins';
  const by = a.filter((x, i) => x.bypass !== b[i].bypass).length;
  if (by) return `${by} plugin bypass${by > 1 ? 'es' : ''}`;
  if (a.some((x, i) => x.state !== b[i].state)) return 'plugin settings';
  return null;
}

/** One strip's changes, e.g. "fader −10.0 → −4.0, unmute, 2 sends". */
function stripChanges(a: Channel | Bus, b: Channel | Bus): string[] {
  const out: string[] = [];
  if (a.name !== b.name) out.push(`renamed ${b.name}`);
  if (!near(a.faderDb, b.faderDb)) out.push(`fader ${db(a.faderDb)} → ${db(b.faderDb)}`);
  if (a.mute !== b.mute) out.push(b.mute ? 'mute' : 'unmute');
  if ('pan' in a && 'pan' in b && !near(a.pan, b.pan)) out.push('pan');
  if ('gainDb' in a && 'gainDb' in b && !near(a.gainDb, b.gainDb)) out.push(`gain ${a.gainDb.toFixed(1)} → ${b.gainDb.toFixed(1)}`);
  const sc = sendsChanged(a.sends, b.sends);
  if (sc) out.push(`${sc} send${sc > 1 ? 's' : ''}`);
  if ('mainAssign' in a && 'mainAssign' in b && a.mainAssign !== b.mainAssign) out.push(b.mainAssign ? 'to Main' : 'off Main');
  if ('output' in a && (a as Bus).output !== (b as Bus).output) out.push('output');
  const r = rackChanged(a.inserts, b.inserts);
  if (r) out.push(r);
  return out;
}

export interface CueChange {
  strip: string;
  what: string[];
}

/** What recalling `scene` would change now (recall scope and safes respected). */
export function sceneChanges(s: ConsoleState, scene: Scene): CueChange[] {
  const next = applyScene(s, scene);
  const out: CueChange[] = [];
  s.channels.forEach((c, i) => {
    const w = stripChanges(c, next.channels[i]);
    if (w.length) out.push({ strip: next.channels[i].name, what: w });
  });
  s.buses.forEach((b, i) => {
    const w = stripChanges(b, next.buses[i]);
    if (w.length) out.push({ strip: next.buses[i].name, what: w });
  });
  const m: string[] = [];
  if (!near(s.main.faderDb, next.main.faderDb)) m.push(`fader ${db(s.main.faderDb)} → ${db(next.main.faderDb)}`);
  if (s.main.mute !== next.main.mute) m.push(next.main.mute ? 'mute' : 'unmute');
  const mr = rackChanged(s.main.inserts, next.main.inserts);
  if (mr) m.push(mr);
  if (m.length) out.push({ strip: 'Main LR', what: m });
  s.dcas.forEach((d, i) => {
    const n = next.dcas[i];
    const w: string[] = [];
    if (!near(d.faderDb, n.faderDb)) w.push(`fader ${db(d.faderDb)} → ${db(n.faderDb)}`);
    if (d.mute !== n.mute) w.push(n.mute ? 'mute' : 'unmute');
    if (w.length) out.push({ strip: n.name, what: w });
  });
  return out;
}

/** The scene GO recalls next (after the current one; the first when none is current). */
export function nextCue(s: Pick<ConsoleState, 'scenes' | 'currentScene'>): Scene | undefined {
  const i = s.scenes.findIndex((x) => x.id === s.currentScene);
  return s.scenes[i + 1];
}
