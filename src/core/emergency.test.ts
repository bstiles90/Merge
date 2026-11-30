import { beforeEach, describe, expect, it } from 'vitest';
import { defaultState } from './defaults';
import { buildMixPlan } from './plan';
import { parseShow, serializeShow, useConsole } from './store';
import type { ConsoleState, InsertSlot } from './types';

const plug = (id: string, bypass = false): InsertSlot => ({ id, pluginId: 'vst3:x', bypass, params: {} });

function show(): ConsoleState {
  const s = defaultState();
  return { ...s, channels: s.channels.map((c) => (c.id === 'ch1' ? { ...c, inserts: [plug('a'), plug('b', true)] } : c)) };
}

describe('emergency plugin controls', () => {
  beforeEach(() => useConsole.getState().loadShow(show()));

  it('bypass all bypasses every plugin and puts each back as it was', () => {
    const st = useConsole.getState();
    st.dispatch({ type: 'plugins.bypassAll', args: {} });
    expect(buildMixPlan(useConsole.getState()).channels[0].inserts.map((i) => i.bypass)).toEqual([true, true]);
    useConsole.getState().dispatch({ type: 'plugins.bypassAll', args: {} });
    expect(buildMixPlan(useConsole.getState()).channels[0].inserts.map((i) => i.bypass)).toEqual([false, true]);
    // the slots themselves never changed
    expect(useConsole.getState().channels[0].inserts.map((i) => i.bypass)).toEqual([false, true]);
  });

  it('safe mode loads no plugins but keeps them in the show', () => {
    useConsole.getState().dispatch({ type: 'plugins.safeMode', args: {} });
    const s = useConsole.getState();
    expect(buildMixPlan(s).channels[0].inserts).toEqual([]);
    expect(s.channels[0].inserts.length).toBe(2);
    // a show opened in safe mode stays in safe mode
    s.loadShow(show());
    expect(useConsole.getState().safeMode).toBe(true);
    useConsole.getState().dispatch({ type: 'plugins.safeMode', args: {} });
    expect(buildMixPlan(useConsole.getState()).channels[0].inserts.length).toBe(2);
  });

  it('none of it is saved in the show', () => {
    const st = useConsole.getState();
    st.dispatch([{ type: 'plugins.bypassAll', args: {} }, { type: 'console.lock', args: {} }]);
    const text = serializeShow(useConsole.getState());
    expect(text).not.toContain('pluginsBypassed');
    expect(text).not.toContain('"locked"');
    expect(parseShow(text).locked).toBeFalsy();
    useConsole.getState().dispatch({ type: 'console.lock', args: {} });
  });

  it('a locked console ignores everything but unlock', () => {
    const st = useConsole.getState();
    st.dispatch({ type: 'console.lock', args: {} });
    expect(useConsole.getState().locked).toBe(true);
    useConsole.getState().dispatch({ type: 'channel.mute.toggle', args: { id: 'ch1' } });
    expect(useConsole.getState().channels[0].mute).toBe(false);
    useConsole.getState().update((s) => ({ ...s, userKeys: [{ id: 'k1', label: 'Mute', color: '', mode: 'latch', actions: [{ type: 'channel.mute.toggle', args: { id: 'ch1' } }] } as any] }));
    useConsole.getState().pressKey('k1');
    expect(useConsole.getState().channels[0].mute).toBe(false);
    useConsole.getState().dispatch({ type: 'console.lock', args: {} });
    expect(useConsole.getState().locked).toBe(false);
    useConsole.getState().dispatch({ type: 'channel.mute.toggle', args: { id: 'ch1' } });
    expect(useConsole.getState().channels[0].mute).toBe(true);
  });
});
