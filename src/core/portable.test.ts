import { describe, expect, it } from 'vitest';
import { defaultState } from './defaults';
import { clipFiles, describeMissing, missingPlugins, relinkClips } from './portable';
import type { Clip } from './types';

const clip = (id: string, file: string): Clip => ({ id, trackId: 'ch1', name: id, start: 0, offset: 0, duration: 1, bufferId: id, channels: 1, file });

describe('portable shows', () => {
  it('lists and relinks clip files', () => {
    const s = { ...defaultState(), clips: [clip('a', '/old/Kick.wav'), clip('b', '/old/Kick.wav'), clip('c', '/old/Snare.wav')] };
    expect(clipFiles(s)).toEqual(['/old/Kick.wav', '/old/Snare.wav']);
    const r = relinkClips(s, { '/old/Kick.wav': '/new/Kick.wav' });
    expect(r.clips.map((c) => c.file)).toEqual(['/new/Kick.wav', '/new/Kick.wav', '/old/Snare.wav']);
    expect(r.clips[2]).toBe(s.clips[2]);
  });

  it('reports plugins this computer does not have', () => {
    const d = defaultState();
    const ins = (id: string, pluginId: string, name: string, offline = false) => ({ id, pluginId, pluginName: name, bypass: false, params: {}, ...(offline ? { offline } : {}) });
    const s = {
      ...d,
      channels: d.channels.map((c, i) => (i === 0 ? { ...c, name: 'Kick', inserts: [ins('1', 'vst3:proq', 'Pro-Q 3'), ins('2', 'au:here', 'Here')] } : i === 1 ? { ...c, name: 'Snare', inserts: [ins('3', 'vst3:proq', 'Pro-Q 3'), ins('4', 'vst3:gone', 'Gone', true)] } : c)),
    };
    const m = missingPlugins(s, (id) => id === 'au:here');
    expect(m.map((x) => x.slotId)).toEqual(['1', '3']);
    expect(describeMissing(m)).toBe('Pro-Q 3 (Kick, Snare)');
  });
});
