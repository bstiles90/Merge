import type { Bus, Channel, ConsoleState, Dca, InsertSlot, MixSnapshot, SafePart, SafeSet, Scene } from './types';

export function takeSnapshot(s: ConsoleState): MixSnapshot {
  return structuredClone({
    channels: s.channels,
    buses: s.buses,
    main: s.main,
    dcas: s.dcas,
    muteGroups: s.muteGroups,
  });
}

/** The parts a strip's recall safe can protect, with what each covers. */
export const SAFE_PARTS: { id: SafePart; label: string; about: string }[] = [
  { id: 'input', label: 'Input', about: 'Polarity and delay (gain is never in a scene: it follows the line check)' },
  { id: 'fader', label: 'Fader', about: 'Fader level' },
  { id: 'mute', label: 'Mute', about: 'Mute on / off' },
  { id: 'pan', label: 'Pan', about: 'Pan / balance' },
  { id: 'sends', label: 'Sends', about: 'Send levels, on / off and tap points' },
  { id: 'routing', label: 'Routing', about: 'Main LR and bus assignments (bus: its output)' },
  { id: 'groups', label: 'Groups', about: 'DCA and mute-group membership' },
  { id: 'inserts', label: 'Plugins', about: 'The whole plugin rack and its settings (single slots: the lock on each plugin)' },
  { id: 'name', label: 'Name', about: 'Name and colour' },
];

export const isSafe = (strip: { recallSafe: boolean; safe?: SafeSet }, part: SafePart) => strip.recallSafe || !!strip.safe?.[part];

/** Scene rack with the current rack's safed slots kept (in their place, with their settings). */
function mergeInserts(cur: InsertSlot[], saved: InsertSlot[]): InsertSlot[] {
  // a plugin switched off (e.g. it crashed Merge) stays off through scene recalls
  const off = new Set(cur.filter((i) => i.offline).map((i) => i.id));
  if (off.size) saved = saved.map((i) => (off.has(i.id) ? { ...i, offline: true } : i));
  const keep = cur.filter((i) => i.recallSafe);
  if (!keep.length) return saved;
  const out = saved.filter((i) => !keep.some((k) => k.id === i.id));
  for (const k of keep) out.splice(Math.min(cur.indexOf(k), out.length), 0, k);
  return out.slice(0, 8);
}

/** Is this parameter group / strip / plugin slot in the scene's recall scope? */
export const partInScope = (scene: Scene, part: SafePart) => !scene.scope?.off?.includes(part);
export const stripInScope = (scene: Scene, key: string) => !scene.scope?.skip?.includes(key);
export const slotInScope = (scene: Scene, slot: number) => !scene.scope?.pluginsOff?.includes(slot);

/** A recalled rack with the scene's out-of-scope slots kept as they are now (by position). */
function scopeSlots(scene: Scene, cur: InsertSlot[], recalled: InsertSlot[]): InsertSlot[] {
  if (!scene.scope?.pluginsOff?.length) return recalled;
  const out: InsertSlot[] = [];
  for (let i = 0; i < Math.max(cur.length, recalled.length); i++) {
    const x = slotInScope(scene, i) ? recalled[i] : cur[i];
    if (x) out.push(x);
  }
  return out.slice(0, 8);
}

function recallChannel(cur: Channel, saved: Channel, scene: Scene): Channel {
  if (cur.recallSafe || !stripInScope(scene, cur.id)) return cur;
  const safe = (p: SafePart) => isSafe(cur, p) || !partInScope(scene, p);
  return {
    ...cur,
    // gain is never recalled: it's set for this week's preamps (line check), not per scene
    ...(safe('input') ? {} : { phaseInvert: saved.phaseInvert, delayMs: saved.delayMs }),
    ...(safe('fader') ? {} : { faderDb: saved.faderDb }),
    ...(safe('mute') ? {} : { mute: saved.mute }),
    ...(safe('pan') ? {} : { pan: saved.pan }),
    ...(safe('sends') ? {} : { sends: saved.sends }),
    ...(safe('routing') ? {} : { mainAssign: saved.mainAssign, routes: saved.routes }),
    ...(safe('groups') ? {} : { dcas: saved.dcas, muteGroups: saved.muteGroups }),
    ...(safe('inserts') ? {} : { inserts: scopeSlots(scene, cur.inserts, mergeInserts(cur.inserts, saved.inserts)) }),
    ...(safe('name') ? {} : { name: saved.name, color: saved.color }),
    // never recalled: input source, mono/stereo, solo, record arm, playback mode, the safes themselves
  };
}

function recallBus(cur: Bus, saved: Bus, scene: Scene): Bus {
  if (cur.recallSafe || !stripInScope(scene, cur.id)) return cur;
  const safe = (p: SafePart) => isSafe(cur, p) || !partInScope(scene, p);
  return {
    ...cur,
    ...(safe('input') ? {} : { delayMs: saved.delayMs }),
    ...(safe('fader') ? {} : { faderDb: saved.faderDb }),
    ...(safe('mute') ? {} : { mute: saved.mute }),
    ...(safe('sends') ? {} : { sends: saved.sends }),
    ...(safe('routing') ? {} : { output: saved.output }),
    ...(safe('groups') ? {} : { muteGroups: saved.muteGroups, dcas: saved.dcas ?? [] }),
    ...(safe('inserts') ? {} : { inserts: scopeSlots(scene, cur.inserts, mergeInserts(cur.inserts, saved.inserts)) }),
    ...(safe('name') ? {} : { name: saved.name, color: saved.color }),
    // never recalled: whether the bus exists, its type, solo, the safes
  };
}

/**
 * Recall a scene, honouring the global recall scope and per-strip recall safes (whole strip,
 * parts of it, or single plugin slots). Live-session things (input source, solo, record arm,
 * playback mode) are never recalled.
 */
export function applyScene(s: ConsoleState, scene: Scene): ConsoleState {
  const snap = structuredClone(scene.snapshot);
  const scope = s.sceneScope;
  const next: ConsoleState = { ...s, currentScene: scene.id };

  if (scope.channels) {
    next.channels = s.channels.map((cur) => {
      const saved = snap.channels.find((c) => c.id === cur.id);
      return saved ? recallChannel(cur, saved, scene) : cur;
    });
  }
  if (scope.buses) {
    next.buses = s.buses.map((cur) => {
      const saved = snap.buses.find((b) => b.id === cur.id);
      return saved ? recallBus(cur, saved, scene) : cur;
    });
  }
  // scenes stored before newer main fields existed keep the current values
  if (scope.main && stripInScope(scene, 'main')) {
    const on = (p: SafePart) => partInScope(scene, p);
    const m = snap.main;
    next.main = {
      ...s.main,
      ...(on('fader') ? { faderDb: m.faderDb } : {}),
      ...(on('mute') ? { mute: m.mute } : {}),
      ...(on('input') ? { delayMs: m.delayMs } : {}),
      ...(on('inserts') ? { inserts: scopeSlots(scene, s.main.inserts, mergeInserts(s.main.inserts, m.inserts ?? s.main.inserts)), rackBypass: m.rackBypass } : {}),
    };
  }
  if (scope.dcas) {
    const on = (p: SafePart) => partInScope(scene, p);
    next.dcas = s.dcas.map((cur): Dca => {
      const saved = snap.dcas.find((d) => d.id === cur.id);
      if (!saved || !stripInScope(scene, cur.id)) return cur;
      return { ...cur, ...(on('fader') ? { faderDb: saved.faderDb } : {}), ...(on('mute') ? { mute: saved.mute } : {}), ...(on('name') ? { name: saved.name, color: saved.color } : {}) };
    });
  }
  if (scope.muteGroups && stripInScope(scene, 'mutes') && partInScope(scene, 'mute')) next.muteGroups = snap.muteGroups;
  return next;
}
