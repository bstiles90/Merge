// Turning a plugin slot off: it stays in the show (with its settings) but isn't loaded at all.
// Used when a plugin crashed Merge: the next launch switches that one off instead of crashing again.

import type { ConsoleState, InsertSlot } from './types';

type Strips = Pick<ConsoleState, 'channels' | 'buses' | 'main'>;

/** The strips with slot `slotId` turned off (or on), and the name of the strip it's on (null = not found). */
export function setSlotOffline<S extends Strips>(s: S, slotId: string, offline: boolean): { state: S; strip: string | null } {
  let strip: string | null = null;
  const fix = (list: InsertSlot[], name: string) => {
    if (!list.some((i) => i.id === slotId)) return list;
    strip = name;
    return list.map((i) => (i.id !== slotId ? i : offline ? { ...i, offline: true } : (({ offline: _o, ...rest }) => rest)(i)));
  };
  const state = {
    ...s,
    channels: s.channels.map((c) => ({ ...c, inserts: fix(c.inserts, c.name) })),
    buses: s.buses.map((b) => ({ ...b, inserts: fix(b.inserts, b.name) })),
    main: { ...s.main, inserts: fix(s.main.inserts, 'Main LR') },
  };
  return { state, strip };
}

/** Every slot running the same plugin as `slotId` turned off (a plugin that crashes in one place
 *  crashes in the others too): the strips they're on, and how many. */
export function setPluginOffEverywhere<S extends Strips>(s: S, slotId: string): { state: S; strips: string[]; count: number } {
  const all = [...s.channels.flatMap((c) => c.inserts), ...s.buses.flatMap((b) => b.inserts), ...s.main.inserts];
  const pluginId = all.find((i) => i.id === slotId)?.pluginId;
  if (!pluginId) return { state: s, strips: [], count: 0 };
  const strips: string[] = [];
  let count = 0;
  const fix = (list: InsertSlot[], name: string) => {
    if (!list.some((i) => i.pluginId === pluginId && !i.offline)) return list;
    strips.push(name);
    return list.map((i) => (i.pluginId === pluginId && !i.offline ? (count++, { ...i, offline: true }) : i));
  };
  const state = {
    ...s,
    channels: s.channels.map((c) => ({ ...c, inserts: fix(c.inserts, c.name) })),
    buses: s.buses.map((b) => ({ ...b, inserts: fix(b.inserts, b.name) })),
    main: { ...s.main, inserts: fix(s.main.inserts, 'Main LR') },
  };
  return { state, strips, count };
}

export interface CrashedPlugin {
  kind: string; // "render" | "load"
  slotId: string;
  name: string;
}

export function crashNotice(p: CrashedPlugin, strip: string) {
  const when = p.kind === 'load' ? 'while it was loading' : 'while it was processing audio';
  return `${p.name} on ${strip} crashed Merge ${when}, so it's switched off (its settings are kept). Turn it back on from its rack menu when you want to try it again.`;
}
