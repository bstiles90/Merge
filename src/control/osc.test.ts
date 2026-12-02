import { describe, expect, it } from 'vitest';
import { defaultState } from '../core/defaults';
import { runActions } from '../core/actions';
import { oscCalls } from './osc';

const s = defaultState();
const run = (address: string, ...args: unknown[]) => runActions(s, oscCalls(s, address, args).calls);

describe('OSC', () => {
  it('sets faders in dB or by position', () => {
    expect(run('/merge/ch/3/fader', -6.5).channels[2].faderDb).toBe(-6.5);
    expect(run('/merge/bus/2/fader', -10).buses[1].faderDb).toBe(-10);
    expect(run('/merge/main/fader', -3).main.faderDb).toBe(-3);
    expect(run('/merge/ch/1/level', 0).channels[0].faderDb).toBe(-Infinity);
    const mid = run('/merge/ch/1/level', 0.5).channels[0].faderDb;
    expect(mid).toBeGreaterThan(-40);
    expect(mid).toBeLessThan(0);
  });

  it('mutes: 1 / 0 set, no value toggles', () => {
    expect(run('/merge/ch/1/mute', 1).channels[0].mute).toBe(true);
    expect(run('/merge/ch/1/mute', 0).channels[0].mute).toBe(false);
    expect(run('/merge/ch/1/mute').channels[0].mute).toBe(true);
    expect(run('/merge/bus/1/mute', 0).buses[0].mute).toBe(false); // already unmuted: nothing
    expect(run('/merge/main/mute', 1).main.mute).toBe(true);
  });

  it('cues, keys and emergency controls', () => {
    const withCues = { ...s, scenes: [{ id: 'a', name: 'Walk-in', snapshot: {} as any }, { id: 'b', name: 'Sermon', cue: '12', snapshot: {} as any }] };
    expect(oscCalls(withCues, '/merge/cue', ['12']).calls).toEqual([{ type: 'scene.recall', args: { id: 'b' } }]);
    expect(oscCalls(withCues, '/merge/cue', ['walk-in']).calls[0].args.id).toBe('a');
    expect(oscCalls(withCues, '/merge/go', []).calls[0].type).toBe('scene.next');
    const keyed = { ...s, userKeys: [{ id: 'k1' } as any] };
    expect(oscCalls(keyed, '/merge/key/1', []).key).toEqual({ id: 'k1', down: 'tap' });
    expect(oscCalls(keyed, '/merge/key/1', [0]).key).toEqual({ id: 'k1', down: false });
    expect(run('/merge/plugins/bypass', 1).pluginsBypassed).toBe(true);
    expect(run('/merge/lock', 1).locked).toBe(true);
    expect(oscCalls(s, '/other/thing', [1]).calls).toEqual([]);
    expect(oscCalls(s, '/merge/ch/999/fader', [0]).calls).toEqual([]);
  });
});

describe('OSC line check (started remotely, no operator)', () => {
  it('/merge/linecheck 1 turns it on, 0 off, no value toggles; sending 1 twice keeps it on', () => {
    let s = defaultState();
    const send = (args: unknown[]) => (s = runActions(s, oscCalls(s, '/merge/linecheck', args).calls));
    send([1]);
    expect(s.lineCheckOn).toBe(true);
    send([1]);
    expect(s.lineCheckOn).toBe(true);
    send([0]);
    expect(s.lineCheckOn).toBe(false);
    send([]);
    expect(s.lineCheckOn).toBe(true);
  });
});
