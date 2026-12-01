import { describe, expect, it } from 'vitest';
import { defaultState } from './defaults';
import { buildMixPlan } from './plan';
import { sidechainSources, withSidechain } from './sidechain';
import type { ConsoleState, InsertSlot } from './types';

const plug = (id: string, sidechain?: InsertSlot['sidechain']): InsertSlot => ({ id, pluginId: 'au:trackspacer', bypass: false, params: {}, ...(sidechain ? { sidechain } : {}) });

function show(): ConsoleState {
  const s = defaultState();
  // ch2 = Bass with Trackspacer, keyed from ch1 = Kick
  return { ...s, channels: s.channels.map((c) => (c.id === 'ch2' ? { ...c, inserts: [plug('ts', { source: 'ch1' })] } : c)) };
}

describe('sidechain', () => {
  it('sends the key to the engine with the plugin', () => {
    const p = buildMixPlan(show());
    // post-fader unless pre was chosen: the key follows the mix
    expect(p.channels[1].inserts[0].sc).toEqual({ src: 'ch1', post: true });
    const pre = { ...show(), channels: show().channels.map((c) => (c.id === 'ch2' ? { ...c, inserts: [plug('ts', { source: 'ch1', post: false })] } : c)) };
    expect(buildMixPlan(pre).channels[1].inserts[0].sc).toEqual({ src: 'ch1', post: false });
  });

  it('a key taken before the source\'s plugins goes to the engine as input (never post)', () => {
    const s = show();
    const keyedIn = { ...s, channels: s.channels.map((c) => (c.id === 'ch2' ? { ...c, inserts: [plug('ts', { source: 'ch1', input: true, post: true })] } : c)) };
    expect(buildMixPlan(keyedIn).channels[1].inserts[0].sc).toEqual({ src: 'ch1', post: false, input: true });
  });

  it("a channel's plugin can be keyed from other channels only, never itself", () => {
    const s = show();
    const src = sidechainSources(s, { kind: 'channel', id: 'ch2' }).map((x) => x.id);
    expect(src).toContain('ch1');
    expect(src).not.toContain('ch2');
    expect(src.some((x) => x.startsWith('bus'))).toBe(false);
  });

  it('never offers a key that would loop (kick keyed from the bass that is keyed from the kick)', () => {
    const s = show();
    s.channels[0].inserts = [plug('k1')];
    expect(sidechainSources(s, { kind: 'channel', id: 'ch1' }).map((x) => x.id)).not.toContain('ch2');
  });

  it('a bus plugin can be keyed from channels and from buses it does not feed', () => {
    const s0 = defaultState();
    const s = { ...s0, buses: s0.buses.map((b) => (b.id === 'bus1' ? { ...b, output: 'bus2' } : b)) };
    const src = sidechainSources(s, { kind: 'bus', id: 'bus2' }).map((x) => x.id);
    expect(src).toContain('ch1');
    expect(src).not.toContain('bus2');
    // bus1 feeds bus2: keying bus1's plugin from bus2 would loop
    expect(sidechainSources(s, { kind: 'bus', id: 'bus1' }).map((x) => x.id)).not.toContain('bus2');
  });

  it('a bus keyed from another bus is processed after it', () => {
    const s0 = defaultState();
    const s = { ...s0, buses: s0.buses.map((b) => (b.id === 'bus1' ? { ...b, inserts: [plug('d', { source: 'bus8' })] } : b)) };
    const order = buildMixPlan(s).busOrder;
    expect(order.indexOf('bus8')).toBeLessThan(order.indexOf('bus1'));
  });

  it('withSidechain sets and clears the source', () => {
    const s = show();
    const set = { ...s, ...withSidechain(s, 'ts', { source: 'ch3', post: true }) };
    expect(set.channels[1].inserts[0].sidechain).toEqual({ source: 'ch3', post: true });
    const cleared = { ...set, ...withSidechain(set, 'ts', undefined) };
    expect(cleared.channels[1].inserts[0].sidechain).toBeUndefined();
    expect(buildMixPlan(cleared).channels[1].inserts[0].sc).toBeUndefined();
  });
});
