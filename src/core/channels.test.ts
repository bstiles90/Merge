import { describe, expect, it } from 'vitest';
import { addChannel, MAX_CHANNELS } from './channels';
import { defaultState, LAYER_SLOTS } from './defaults';
import { buildMixPlan } from './plan';

describe('adding a channel strip', () => {
  it('adds a named stereo channel on the page in focus, selected, fader down', () => {
    const s = defaultState();
    const page = s.layers.find((l) => l.id === s.currentLayer)!;
    const before = s.channels.length;
    const { patch, id } = addChannel({ ...s, layers: s.layers.map((l) => (l.id === page.id ? { ...l, slots: [...l.slots.slice(0, LAYER_SLOTS - 1), null] } : l)) }, { name: 'Pastor', stereo: true });
    const next = { ...s, ...patch };
    expect(next.channels.length).toBe(before + 1);
    const ch = next.channels.find((c) => c.id === id)!;
    expect(ch.name).toBe('Pastor');
    expect(ch.stereo).toBe(true);
    expect(ch.faderDb).toBe(-Infinity);
    expect(next.layers.find((l) => l.id === next.currentLayer)!.slots.some((r) => r?.kind === 'channel' && r.id === id)).toBe(true);
    expect(next.selected).toEqual({ kind: 'channel', id });
    // and the engine gets it
    expect(buildMixPlan(next).channels.length).toBe(before + 1);
  });

  it('opens a new page when every page is full', () => {
    const s = defaultState();
    const full = { ...s, layers: s.layers.map((l) => ({ ...l, slots: l.slots.map((r) => r ?? { kind: 'main' as const }) })) };
    const { patch, id } = addChannel(full, { name: 'Guest 2' });
    const next = { ...full, ...patch };
    expect(next.layers.length).toBe(full.layers.length + 1);
    expect(next.layers[next.layers.length - 1].slots[0]).toEqual({ kind: 'channel', id });
    expect(next.currentLayer).toBe(next.layers[next.layers.length - 1].id);
  });

  it('stops at 64 channels unless one is spare', () => {
    let s = defaultState();
    while (s.channels.length < MAX_CHANNELS) s = { ...s, ...addChannel(s).patch };
    // all on pages now (addChannel placed them): none spare
    expect(addChannel(s).id).toBeNull();
    // take one off every page: it becomes spare and is reused
    const spare = s.channels[s.channels.length - 1].id;
    s = { ...s, layers: s.layers.map((l) => ({ ...l, slots: l.slots.map((r) => (r?.kind === 'channel' && r.id === spare ? null : r)) })) };
    expect(addChannel(s, { name: 'Reused' }).id).toBe(spare);
  });
});
