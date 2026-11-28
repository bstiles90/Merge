import { describe, expect, it } from 'vitest';
import { clipsForAssignments, nameScore, parseName, proposeMultitrack, rememberAssignments } from './multitrackMatch';

// channel names from a real Logic import
const NAMES = ['Kick Out', 'Kick Trigger', 'Snare Top', 'Snare Bot', 'Snare Trigger', 'T1', 'T1 Trigger', 'T2', 'T2 Trigger', 'OH Hat', 'Oh Ride', 'Hi Hat',
  'Bass', 'Synth Bass', 'Acoustic', 'Electric L', 'Electric R', 'Electric 2 L', 'Electric 2 R', 'Keys L', 'Keys R', 'Pads 1', 'Pads 2', 'Synth', 'Lead Vocal', 'BGV', 'Room 1', 'Room 2'];
const channels = NAMES.map((name, i) => ({ id: `ch${i + 1}`, name }));
const id = (n: string) => channels.find((c) => c.name === n)!.id;
const f = (name: string) => ({ file: `/mt/${name}.wav`, name, duration: 300, channels: 1 });

describe('multitrack file → channel matching', () => {
  it('reads recorder-style names', () => {
    expect(parseName('Vox2-1')).toEqual({ words: new Set(['vocal']), nums: ['2', '1'] });
    expect([...parseName('05_LdVox').words]).toEqual(['ldvox']); // run-together words are not guessed
    expect([...parseName('Ld Vox').words].sort()).toEqual(['lead', 'vocal']);
    expect(parseName('T1 Trig')).toEqual({ words: new Set(['tom', 'trigger']), nums: ['1'] });
  });

  it('scores abbreviations and keeps numbers and sides apart', () => {
    expect(nameScore('01 Kick Out', 'Kick Out')).toBe(1);
    expect(nameScore('Ld Vox', 'Lead Vocal')).toBe(1);
    expect(nameScore('Gtr Ac', 'Acoustic')).toBeGreaterThanOrEqual(0.5);
    expect(nameScore('T1', 'T2')).toBeLessThan(0.5);
    expect(nameScore('Keys L', 'Keys R')).toBe(0);
    expect(nameScore('Electric 2 L', 'Electric L')).toBeLessThan(nameScore('Electric 2 L', 'Electric 2 L'));
  });

  it('proposes every file once, best match first, and leaves misfits unassigned', () => {
    const files = ['01 Kick Out', '03 Snare Top', '06 T1', '08 T2', '13 Bass', 'Gtr Ac', 'Elec L', 'Elec R', 'Electric 2 L', 'Ld Vox', 'BV', 'Keys L', 'Keys R', 'Talkback', 'Click'].map(f);
    const p = proposeMultitrack(channels, files);
    const on = (n: string) => p.find((x) => x.file.name === n)!.channelId;
    expect(on('01 Kick Out')).toBe(id('Kick Out'));
    expect(on('03 Snare Top')).toBe(id('Snare Top'));
    expect(on('06 T1')).toBe(id('T1'));
    expect(on('08 T2')).toBe(id('T2'));
    expect(on('13 Bass')).toBe(id('Bass'));
    expect(on('Gtr Ac')).toBe(id('Acoustic'));
    expect(on('Elec L')).toBe(id('Electric L'));
    expect(on('Elec R')).toBe(id('Electric R'));
    expect(on('Electric 2 L')).toBe(id('Electric 2 L'));
    expect(on('Ld Vox')).toBe(id('Lead Vocal'));
    expect(on('BV')).toBe(id('BGV'));
    expect(on('Keys L')).toBe(id('Keys L'));
    expect(on('Talkback')).toBeNull(); // no channel: stays unassigned, never dumped on a free channel
    expect(on('Click')).toBeNull();
    const ids = p.map((x) => x.channelId).filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length); // one file per channel
  });

  it('remembers what the engineer confirmed and uses it next time', () => {
    // "Vox2-1" can't be known to be the lead vocal from its name: the engineer picks it once
    const first = proposeMultitrack(channels, [f('Vox2-1')]);
    expect(first[0].reason).not.toBe('remembered');
    const memory = rememberAssignments({}, [{ file: f('Vox2-1'), channelId: id('Lead Vocal') }], channels);
    expect(memory).toEqual({ 'vox2-1': 'Lead Vocal' });
    const next = proposeMultitrack(channels, [f('Vox2-1'), f('Ld Vox')], memory);
    expect(next[0]).toMatchObject({ channelId: id('Lead Vocal'), reason: 'remembered' });
    expect(next[1].channelId).not.toBe(id('Lead Vocal')); // the remembered file keeps the channel
  });

  it('makes clips only for assigned files, all starting together', () => {
    const clips = clipsForAssignments([{ file: f('Bass'), channelId: 'ch13' }, { file: f('Click'), channelId: null }], 0);
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ trackId: 'ch13', start: 0, offset: 0, file: '/mt/Bass.wav' });
  });
});
