// Moving a show to another Mac or drive: its audio files and plugins.

import type { ConsoleState, InsertSlot } from './types';

/** Every audio file the show's clips play (each once). */
export function clipFiles(s: Pick<ConsoleState, 'clips'>): string[] {
  return [...new Set(s.clips.map((c) => c.file).filter((f): f is string => !!f))];
}

/** The clips with moved files pointed at their new paths (unchanged clips kept as they are). */
export function relinkClips<S extends Pick<ConsoleState, 'clips'>>(s: S, moved: Record<string, string>): Pick<ConsoleState, 'clips'> {
  if (!Object.keys(moved).length) return { clips: s.clips };
  return { clips: s.clips.map((c) => (c.file && moved[c.file] ? { ...c, file: moved[c.file] } : c)) };
}

export interface MissingPlugin {
  name: string;
  strip: string;
  slotId: string;
}

/** Plugins in the show this computer doesn't have (switched-off slots aren't loaded, so they don't count). */
export function missingPlugins(s: Pick<ConsoleState, 'channels' | 'buses' | 'main'>, installed: (pluginId: string) => boolean): MissingPlugin[] {
  const out: MissingPlugin[] = [];
  const scan = (list: InsertSlot[], strip: string) => {
    for (const i of list) if (!i.offline && !installed(i.pluginId)) out.push({ name: i.pluginName || i.pluginId, strip, slotId: i.id });
  };
  s.channels.forEach((c) => scan(c.inserts, c.name));
  s.buses.forEach((b) => scan(b.inserts, b.name));
  scan(s.main.inserts, 'Main LR');
  return out;
}

/** "Pro-Q 3 (Kick, Snare), Weiss DeEss (Vox)" */
export function describeMissing(list: MissingPlugin[]): string {
  const by = new Map<string, string[]>();
  for (const m of list) by.set(m.name, [...(by.get(m.name) ?? []), m.strip]);
  return [...by].map(([name, strips]) => `${name} (${strips.join(', ')})`).join(', ');
}
