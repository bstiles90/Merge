import { describe, expect, it } from 'vitest';
import { addChannel, MAX_CHANNELS } from './channels';
import { defaultState } from './defaults';
import { parseShow, serializeShow } from './store';

describe('64 channels, always', () => {
  it('a new show and an old show both have all 64', () => {
    const s = defaultState();
    expect(s.channels.length).toBe(MAX_CHANNELS);
    // a show saved with 40 channels opens with 64, the extra ones empty, in number order
    const old = { ...s, channels: s.channels.slice(0, 40).map((c, i) => (i === 39 ? { ...c, name: 'Pastor' } : c)) };
    const opened = parseShow(serializeShow(old));
    expect(opened.channels.length).toBe(64);
    expect(opened.channels[39].name).toBe('Pastor');
    expect(opened.channels.map((c) => c.id)).toEqual(Array.from({ length: 64 }, (_, i) => `ch${i + 1}`));
  });

  it('+ Channel sets up the next empty channel on the page in focus', () => {
    const s = defaultState();
    const { patch, id } = addChannel(s, { name: 'Pastor Lav', stereo: true });
    const next = { ...s, ...patch };
    expect(next.channels.length).toBe(64);
    const ch = next.channels.find((c) => c.id === id)!;
    expect(ch.name).toBe('Pastor Lav');
    expect(ch.stereo).toBe(true);
    expect(ch.faderDb).toBe(-Infinity);
    expect(next.selected).toEqual({ kind: 'channel', id });
    expect(next.layers.find((l) => l.id === next.currentLayer)!.slots.some((r) => r?.kind === 'channel' && r.id === id)).toBe(true);
  });

  it('says so when every channel is in use', () => {
    const s = defaultState();
    const full = { ...s, channels: s.channels.map((c, i) => ({ ...c, name: `Mic ${i + 1}` })) };
    expect(addChannel(full).id).toBeNull();
  });
});

describe('hiding unused channels', () => {
  it('lists only channels in use unless unused ones are shown', async () => {
    const { visibleChannels } = await import('./channels');
    const s = defaultState(); // 7 demo channels set up, 57 empty
    expect(visibleChannels(s).map((c) => c.id)).toEqual(['ch1', 'ch2', 'ch3', 'ch4', 'ch5', 'ch6', 'ch7']);
    // a named channel with nothing patched yet still shows
    const named = { ...s, channels: s.channels.map((c) => (c.id === 'ch40' ? { ...c, name: 'Pastor' } : c)) };
    expect(visibleChannels(named).some((c) => c.id === 'ch40')).toBe(true);
    expect(visibleChannels({ ...s, showUnusedChannels: true }).length).toBe(64);
  });
});

describe('48 buses and 16 DCAs, always', () => {
  it('a new show has them, and an older show is padded', () => {
    const s = defaultState();
    expect(s.buses.length).toBe(48);
    expect(s.dcas.length).toBe(16);
    const old = { ...s, dcas: s.dcas.slice(0, 8).map((d, i) => (i === 0 ? { ...d, name: 'Band' } : d)) };
    const opened = parseShow(serializeShow(old));
    expect(opened.dcas.length).toBe(16);
    expect(opened.dcas[0].name).toBe('Band');
    expect(opened.dcas.map((d) => d.id)).toEqual(Array.from({ length: 16 }, (_, i) => `dca${i + 1}`));
  });
});

describe('settings survive the state copy', () => {
  it('meter point and show-unused are kept, saved and reach the engine plan', async () => {
    const { stateOnly } = await import('./store');
    const { buildMixPlan } = await import('./plan');
    const s = { ...defaultState(), meterPoint: 3 as const, showUnusedChannels: true };
    const copied = stateOnly(s);
    expect(copied.meterPoint).toBe(3);
    expect(copied.showUnusedChannels).toBe(true);
    expect(buildMixPlan(copied).meterPoint).toBe(3);
    const reopened = parseShow(serializeShow(copied));
    expect(reopened.meterPoint).toBe(3);
    expect(reopened.showUnusedChannels).toBe(true);
  });
});

describe('reset / clear a channel strip', () => {
  it('reset keeps the name, colour, input and stereo; everything else is fresh', async () => {
    const { resetChannel } = await import('./channels');
    const s = defaultState();
    const ch = { ...s.channels[0], name: 'Headset', color: '#f00', stereo: true, source: { kind: 'input' as const, deviceChannel: 4, freq: 1000 },
      inserts: [{ id: 'i1', pluginId: 'vst3:x', bypass: false, params: {} }], gainDb: 12, faderDb: 0, mute: true, dcas: ['dca1'],
      sends: { bus1: { on: true, levelDb: 0, pre: false } }, rackBypass: true, recallSafe: true };
    const r = resetChannel(ch as any);
    expect([r.name, r.color, r.stereo, r.source.kind, r.source.deviceChannel]).toEqual(['Headset', '#f00', true, 'input', 4]);
    expect([r.inserts.length, r.gainDb, r.faderDb, r.mute, r.dcas.length, Object.keys(r.sends).length, r.rackBypass, r.recallSafe]).toEqual([0, 0, -Infinity, false, 0, 0, undefined, false]);
  });
  it('clear makes it an empty, unused channel', async () => {
    const { clearChannel, isEmptyChannel } = await import('./channels');
    const s = defaultState();
    const c = clearChannel({ ...s.channels[0], name: 'Headset', stereo: true } as any);
    expect(isEmptyChannel(s, c)).toBe(true);
    expect(c.stereo).toBeUndefined();
  });
});


describe('line check gain', () => {
  it('a beta show with a separate trim opens with it folded into the gain', () => {
    const s = defaultState();
    const text = serializeShow({ ...s, channels: s.channels.map((c) => (c.id === 'ch1' ? { ...c, gainDb: 4, trimDb: 3 } as any : c)) });
    const ch1 = parseShow(text).channels[0] as any;
    expect(ch1.gainDb).toBe(7);
    expect(ch1.trimDb).toBeUndefined();
  });
});

describe('line check switch', () => {
  it('is session only: never saved with the show, off when a show opens', () => {
    const s = { ...defaultState(), lineCheckOn: true };
    expect(serializeShow(s)).not.toContain('lineCheckOn');
    expect(parseShow(serializeShow(s)).lineCheckOn).toBe(false);
  });
});

describe('new show', () => {
  it('is empty: no channel has a source (no test noise, tone or speech), no buses, no links', async () => {
    const { emptyShow } = await import('./defaults');
    const { buildMixPlan } = await import('./plan');
    const s = emptyShow();
    expect(s.channels.length).toBe(64);
    expect(s.channels.every((c) => c.source.kind === 'none' && !c.inserts.length)).toBe(true);
    expect(buildMixPlan(s).channels.every((c) => c.src.kind === 'none')).toBe(true);
    expect(s.buses.some((b) => b.created !== false)).toBe(false);
    expect(s.stereoLinks.length).toBe(0);
    // and it survives save / open
    expect(parseShow(serializeShow(s)).channels.every((c) => c.source.kind === 'none')).toBe(true);
  });
});
