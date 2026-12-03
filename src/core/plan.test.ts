import { describe, expect, it } from 'vitest';
import { runAction } from './actions';
import { defaultState } from './defaults';
import { dbToGain } from './mix';
import { buildMixPlan } from './plan';

describe('mix plan for the native engine', () => {
  it('resolves mute groups into channel gains', () => {
    const s = runAction(defaultState(), { type: 'muteGroup.toggle', args: { id: 'mg1' } });
    const p = buildMixPlan(s);
    expect(p.channels[0].post).toBe(0); // Host 1 in "Hosts"
    expect(p.channels[3].post).toBeCloseTo(dbToGain(-12), 5); // Remote isn't
  });

  it('carries mix-minus as computed sends', () => {
    const s0 = defaultState();
    const p = buildMixPlan({ ...s0, buses: s0.buses.map((b) => (b.id === 'bus7' ? { ...b, type: 'mixminus' as const, mixMinusExclude: 'ch4' } : b)) });
    const remote = p.channels[3];
    const host = p.channels[0];
    expect(remote.sends.find((x) => x.bus === 'bus7')).toBeUndefined();
    expect(host.sends.find((x) => x.bus === 'bus7')?.gain).toBeCloseTo(dbToGain(-12), 5);
  });

  it('switches the monitor to cue when anything is soloed', () => {
    const s = runAction(defaultState(), { type: 'channel.solo.toggle', args: { id: 'ch2' } });
    const p = buildMixPlan(s);
    expect(p.monitor.source).toBe('cue');
    expect(p.channels[1].cue).toBe(1);
    expect(p.channels[1].cuePre).toBe(true);
  });

  it('solos in place in virtual soundcheck: others silenced in the mix, their buses kept', () => {
    const s0 = defaultState();
    // every channel with a recording plays it back; ch1 feeds bus3 (a verb, say), which feeds main
    const vsc = {
      ...s0,
      clips: [{ id: 'k1', trackId: 'ch1', name: 'a', start: 0, offset: 0, duration: 10, bufferId: 'a', channels: 1 }, { id: 'k2', trackId: 'ch2', name: 'b', start: 0, offset: 0, duration: 10, bufferId: 'b', channels: 1 }],
      channels: s0.channels.map((c) =>
        c.id === 'ch1' ? { ...c, inputMode: 'playback' as const, solo: true, sends: { ...c.sends, bus3: { on: true, levelDb: 0, pre: false } } }
        : c.id === 'ch2' ? { ...c, inputMode: 'playback' as const } : c),
    };
    const p = buildMixPlan(vsc);
    expect(p.monitor.source).not.toBe('cue');                // the house mix itself is soloed
    expect(p.channels[0].post).toBeGreaterThan(0);           // the soloed channel plays
    expect(p.channels[0].cue).toBe(0);
    expect(p.channels[1].post).toBe(0);                      // everything else is silent
    expect(p.channels[2].post).toBe(0);
    expect(p.buses.find((b) => b.id === 'bus3')!.out).toBeGreaterThan(0); // its bus stays in
  });

  it('a soloed bus in virtual soundcheck keeps the channels feeding it', () => {
    const s0 = defaultState();
    const vsc = {
      ...s0,
      clips: [{ id: 'k1', trackId: 'ch1', name: 'a', start: 0, offset: 0, duration: 10, bufferId: 'a', channels: 1 }],
      channels: s0.channels.map((c) => (c.id === 'ch1' ? { ...c, inputMode: 'playback' as const, sends: { ...c.sends, bus3: { on: true, levelDb: 0, pre: false } } } : c)),
      buses: s0.buses.map((b) => (b.id === 'bus3' ? { ...b, solo: true } : b)),
    };
    const p = buildMixPlan(vsc);
    expect(p.channels[0].post).toBeGreaterThan(0);
    expect(p.channels[1].post).toBe(0);
    expect(p.buses.find((b) => b.id === 'bus3')!.out).toBeGreaterThan(0);
    expect(p.buses.find((b) => b.id === 'bus3')!.cuePre + p.buses.find((b) => b.id === 'bus3')!.cuePost).toBe(0);
  });

  it('a soloed verb return plays the verb only: the vocal feeding it is heard through the send, not dry', () => {
    const s0 = defaultState();
    // ch1 (a vocal) goes to Main LR and to the Vocals group (bus2), and sends to two verbs (bus3, bus4)
    const vsc = {
      ...s0,
      clips: [{ id: 'k1', trackId: 'ch1', name: 'a', start: 0, offset: 0, duration: 10, bufferId: 'a', channels: 1 }],
      channels: s0.channels.map((c) => (c.id === 'ch1'
        ? { ...c, inputMode: 'playback' as const, mainAssign: true, routes: ['bus2'], faderDb: 0,
            sends: { ...c.sends, bus3: { on: true, levelDb: 0, pre: false }, bus4: { on: true, levelDb: 0, pre: false } } }
        : c)),
      buses: s0.buses.map((b) => (b.id === 'bus3' ? { ...b, created: true, solo: true, output: 'main' as const }
        : b.id === 'bus2' || b.id === 'bus4' ? { ...b, created: true, output: 'main' as const } : b)),
    };
    const p = buildMixPlan(vsc);
    const ch1 = p.channels[0];
    const send = (bus: string) => ch1.sends.find((x: { bus: string }) => x.bus === bus)?.gain ?? 0;
    expect(ch1.main).toBe(0);              // no dry vocal in Main LR
    expect(send('bus3')).toBeGreaterThan(0); // it still feeds the soloed verb
    expect(send('bus4')).toBe(0);            // not the other verb
    expect(send('bus2')).toBe(0);            // nor the Vocals group
    expect(p.buses.find((b) => b.id === 'bus3')!.out).toBeGreaterThan(0);
    expect(p.buses.find((b) => b.id === 'bus4')!.out).toBe(0);
  });

  it('a soloed group bus still plays its channels (their path into it is the soloed path)', () => {
    const s0 = defaultState();
    const vsc = {
      ...s0,
      clips: [{ id: 'k1', trackId: 'ch1', name: 'a', start: 0, offset: 0, duration: 10, bufferId: 'a', channels: 1 }],
      channels: s0.channels.map((c) => (c.id === 'ch1' ? { ...c, inputMode: 'playback' as const, mainAssign: false, routes: ['bus2'], faderDb: 0 } : c)),
      buses: s0.buses.map((b) => (b.id === 'bus2' ? { ...b, created: true, solo: true, output: 'main' as const } : b)),
    };
    const p = buildMixPlan(vsc);
    expect(p.channels[0].sends.find((x: { bus: string }) => x.bus === 'bus2')!.gain).toBeGreaterThan(0);
    expect(p.buses.find((b) => b.id === 'bus2')!.out).toBeGreaterThan(0);
  });

  it('sends a direct out only for channels an output is patched from, with their tap', () => {
    const s = defaultState();
    s.io = { ...s.io, outputPatch: [{ src: 'main', side: 0 }, { src: 'main', side: 1 }, { src: 'ch3', side: 0 }] };
    s.channels = s.channels.map((c) => (c.id === 'ch3' ? { ...c, directTap: 'post' } : c));
    const p = buildMixPlan(s);
    expect(p.channels[2].direct).toBe('post');
    expect(p.channels[0].direct).toBeUndefined();
    expect(p.outputs[2]).toEqual({ src: 'ch3', side: 0 });
    // the default tap: after the plugins, before the fader
    s.io.outputPatch[3] = { src: 'ch1', side: 0 };
    expect(buildMixPlan(s).channels[0].direct).toBe('pre');
  });

  it('talkback no longer reaches the plan (direct outs replace it)', () => {
    const s = defaultState();
    const on = runAction(s, { type: 'talkback.toggle', args: {} });
    expect(buildMixPlan(on).monitor.gain).toBeCloseTo(buildMixPlan(s).monitor.gain, 6);
    expect('talkback' in buildMixPlan(on)).toBe(false);
  });

  it('lists inserts without heavy plugin state', () => {
    const s = defaultState();
    s.channels[0].inserts = [{ id: 'i1', pluginId: 'vst3:x', bypass: false, params: {}, state: 'AAAA'.repeat(1000) }];
    const p = buildMixPlan(s);
    expect(p.channels[0].inserts).toEqual([{ id: 'i1', pluginId: 'vst3:x', bypass: false }]);
  });
});
