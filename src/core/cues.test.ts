import { describe, expect, it } from 'vitest';
import { nextCue, sceneChanges } from './cues';
import { defaultState } from './defaults';
import { takeSnapshot } from './scenes';
import type { ConsoleState } from './types';

function withScene(): ConsoleState {
  const s = defaultState();
  const changed = { ...s, channels: s.channels.map((c, i) => (i === 0 ? { ...c, faderDb: -4, mute: true } : c)) };
  return { ...s, scenes: [{ id: 'a', name: 'Walk-in', snapshot: takeSnapshot(s) }, { id: 'b', name: 'Sermon', snapshot: takeSnapshot(changed) }], currentScene: 'a' };
}

describe('cue list', () => {
  it('standby is the cue after the current one', () => {
    const s = withScene();
    expect(nextCue(s)?.id).toBe('b');
    expect(nextCue({ ...s, currentScene: null })?.id).toBe('a');
    expect(nextCue({ ...s, currentScene: 'b' })).toBeUndefined();
  });

  it('previews what a recall would change', () => {
    const s = withScene();
    const c = sceneChanges(s, s.scenes[1]);
    expect(c).toHaveLength(1);
    expect(c[0].strip).toBe(s.channels[0].name);
    expect(c[0].what.join(', ')).toMatch(/fader .* → -4\.0, mute/);
    expect(sceneChanges(s, s.scenes[0])).toEqual([]);
  });

  it('a recall-safe strip is not listed', () => {
    const s = withScene();
    const safe = { ...s, channels: s.channels.map((c, i) => (i === 0 ? { ...c, recallSafe: true } : c)) };
    expect(sceneChanges(safe, s.scenes[1])).toEqual([]);
  });
});
