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
