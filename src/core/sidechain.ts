// Sidechain keys: a plugin's sidechain input fed from another strip (Trackspacer on the bass keyed
// from the kick, a compressor keyed from a vocal...). The engineer picks the source per plugin;
// the key is the source's signal after its plugin rack and its fader (post, the default: the
// key follows how it's mixed), or before the fader (pre).
//
// What can key what: a channel's plugin from another channel (the engine runs it after that
// channel); a bus's or Main LR's plugin from any channel or bus that isn't fed by it. A choice that
// would loop is never offered.

import { createsLoop } from './plan';
import type { ConsoleState, InsertSlot } from './types';

export interface SidechainSource { id: string; name: string }
export type InsertOwner = { kind: 'channel' | 'bus'; id: string } | { kind: 'main' };

/** The strip a plugin slot is on. */
export function insertOwner(s: Pick<ConsoleState, 'channels' | 'buses' | 'main'>, slotId: string): InsertOwner | undefined {
  const c = s.channels.find((x) => x.inserts.some((i) => i.id === slotId));
  if (c) return { kind: 'channel', id: c.id };
  const b = s.buses.find((x) => x.inserts.some((i) => i.id === slotId));
  if (b) return { kind: 'bus', id: b.id };
  if (s.main.inserts.some((i) => i.id === slotId)) return { kind: 'main' };
  return undefined;
}

const keyed = (list: InsertSlot[]) => list.map((i) => i.sidechain?.source).filter((x): x is string => !!x);

/** Channel `from` is (directly or through other keys) keyed from channel `to`'s chain: keying `to` from `from` would loop. */
function channelKeyReaches(s: Pick<ConsoleState, 'channels'>, from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === to) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const ch = s.channels.find((x) => x.id === cur);
    if (ch) stack.push(...keyed(ch.inserts).filter((k) => k.startsWith('ch')));
  }
  return false;
}

/** The strips that may key a plugin on `owner`. */
export function sidechainSources(s: ConsoleState, owner: InsertOwner): SidechainSource[] {
  const chans = s.channels.map((c) => ({ id: c.id, name: `${c.id.slice(2)} · ${c.name}` }));
  const buses = s.buses.filter((b) => b.created !== false && b.type !== 'mixminus').map((b) => ({ id: b.id, name: b.name }));
  if (owner.kind === 'channel') return chans.filter((c) => c.id !== owner.id && !channelKeyReaches(s, c.id, owner.id));
  if (owner.kind === 'main') return [...chans, ...buses];
  return [...chans, ...buses.filter((b) => b.id !== owner.id && !createsLoop(s, b.id, owner.id))];
}

/** A slot's key as the engine takes it, or undefined if its source can't key that strip any more. */
export function planSidechain(s: ConsoleState, owner: InsertOwner, ins: InsertSlot): { src: string; post: boolean; input?: boolean } | undefined {
  const sc = ins.sidechain;
  if (!sc?.source) return undefined;
  if (!sidechainSources(s, owner).some((x) => x.id === sc.source)) return undefined;
  // post-fader unless pre was chosen: the key follows the mix (fader, mute, DCAs), as on a console
  return sc.input ? { src: sc.source, post: false, input: true } : { src: sc.source, post: sc.post !== false };
}

/** Set (or clear) a plugin slot's sidechain source. */
export function withSidechain(s: Pick<ConsoleState, 'channels' | 'buses' | 'main'>, slotId: string, sc: InsertSlot['sidechain']): Partial<ConsoleState> {
  const fix = (list: InsertSlot[]) => list.map((i) => (i.id === slotId ? { ...i, sidechain: sc } : i));
  const owner = insertOwner(s, slotId);
  if (!owner) return {};
  if (owner.kind === 'main') return { main: { ...s.main, inserts: fix(s.main.inserts) } };
  if (owner.kind === 'channel') return { channels: s.channels.map((c) => (c.id === owner.id ? { ...c, inserts: fix(c.inserts) } : c)) };
  return { buses: s.buses.map((b) => (b.id === owner.id ? { ...b, inserts: fix(b.inserts) } : b)) };
}

/** Buses keyed from bus `id` (they must run after it). */
export function busesKeyedFrom(s: Pick<ConsoleState, 'buses'>, id: string): string[] {
  return s.buses.filter((b) => b.id !== id && keyed(b.inserts).includes(id)).map((b) => b.id);
}
