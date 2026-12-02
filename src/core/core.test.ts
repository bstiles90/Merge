import { describe, expect, it } from 'vitest';
import { keyIsOn, runAction, runActions } from './actions';
import { defaultState } from './defaults';
import {
  channelEffectiveFaderDb,
  channelMuteReason,
  computeChannelGains,
  dbToGain,
  faderDbToPos,
  faderPosToDb,
} from './mix';
import { applyScene, takeSnapshot } from './scenes';
import { addToPage, deletePage, moveSlot } from './layers';
import { parseShow, serializeShow } from './store';

describe('fader taper', () => {
  it('round-trips', () => {
    for (const db of [-60, -30, -10, -5, 0, 3, 10]) expect(faderPosToDb(faderDbToPos(db))).toBeCloseTo(db, 6);
  });
  it('unity at 75%', () => expect(faderPosToDb(0.75)).toBe(0));
  it('bottom is -inf', () => expect(faderPosToDb(0)).toBe(-Infinity));
});

describe('mute groups and DCAs', () => {
  it('mute group mutes members only', () => {
    let s = defaultState();
    s = runAction(s, { type: 'muteGroup.toggle', args: { id: 'mg1' } });
    const host = s.channels.find((c) => c.id === 'ch1')!;
    const remote = s.channels.find((c) => c.id === 'ch4')!;
    expect(channelMuteReason(s, host)).toMatchObject({ muted: true, self: false, groups: ['mg1'] });
    expect(channelMuteReason(s, remote).muted).toBe(false);
    expect(computeChannelGains(s, host).main).toBe(0);
    // the channel's own mute is untouched
    expect(host.mute).toBe(false);
  });

  it('DCA offsets add to channel fader', () => {
    let s = defaultState();
    s = runAction(s, { type: 'dca.fader.set', args: { id: 'dca1', db: -10 } });
    const host = s.channels.find((c) => c.id === 'ch1')!;
    expect(channelEffectiveFaderDb(s, host)).toBeCloseTo(-22);
  });

  it('DCA mute mutes members', () => {
    const s = runAction(defaultState(), { type: 'dca.mute.toggle', args: { id: 'dca1' } });
    expect(channelMuteReason(s, s.channels[0]).dcas).toEqual(['dca1']);
  });
});

/** A show with a mix-minus feed on bus 7 that leaves out ch4 (hidden in the UI for now, still supported). */
const withMixMinus = (s = defaultState()) => ({ ...s, buses: s.buses.map((b) => (b.id === 'bus7' ? { ...b, type: 'mixminus' as const, mixMinusExclude: 'ch4' } : b)) });

describe('mix-minus', () => {
  it('excludes the remote guest from their own feed', () => {
    const s = withMixMinus();
    const remote = s.channels.find((c) => c.id === 'ch4')!;
    const host = s.channels.find((c) => c.id === 'ch1')!;
    expect(computeChannelGains(s, remote).sends['bus7'].gain).toBe(0);
    expect(computeChannelGains(s, host).sends['bus7'].gain).toBeCloseTo(dbToGain(-12));
  });
});

describe('keys', () => {
  it('LED follows real state', () => {
    let s = defaultState();
    const key = s.userKeys[0];
    expect(keyIsOn(s, key.actions)).toBe(false);
    s = runAction(s, { type: 'muteGroup.set', args: { id: 'mg1', on: true } });
    expect(keyIsOn(s, key.actions)).toBe(true);
  });
});

describe('pages', () => {
  const ch = (n: number) => ({ kind: 'channel' as const, id: `ch${n}` });
  it('drag onto occupied slot inserts and shifts', () => {
    const slots = [ch(1), ch(2), ch(3), ch(4), null];
    expect(moveSlot(slots, 3, 0)).toEqual([ch(4), ch(1), ch(2), ch(3), null]);
    expect(moveSlot(slots, 0, 2)).toEqual([ch(2), ch(3), ch(1), ch(4), null]);
  });
  it('drag onto empty slot just moves', () => {
    expect(moveSlot([ch(1), ch(2), null], 0, 2)).toEqual([null, ch(2), ch(1)]);
  });
  it('drop on page key adds to first free slot once', () => {
    const slots = [ch(1), null, null];
    expect(addToPage(slots, ch(5))).toEqual([ch(1), ch(5), null]);
    expect(addToPage(slots, ch(1))).toBe(slots);
  });

  it('split banks: page keys act on the focused bank only', () => {
    let s = runAction(defaultState(), { type: 'view.banks.toggle', args: {} });
    s = { ...s, focusBank: 'B' };
    s = runAction(s, { type: 'layer.select', args: { id: 'L4' } });
    expect(s.currentLayerB).toBe('L4');
    expect(s.currentLayer).toBe('L1');
    s = runAction(s, { type: 'layer.next', args: {} });
    expect(s.currentLayerB).toBe('L5');
    s = { ...s, ...deletePage(s, 'L5') };
    expect(s.currentLayerB).toBe('L4');
  });
  it('next/prev wrap around', () => {
    let s = defaultState();
    s = runAction(s, { type: 'layer.prev', args: {} });
    expect(s.currentLayer).toBe(s.layers[s.layers.length - 1].id);
    s = runAction(s, { type: 'layer.next', args: {} });
    expect(s.currentLayer).toBe(s.layers[0].id);
  });
});

describe('scenes', () => {
  it('recall respects recall safe and scope', () => {
    let s = defaultState();
    s = runAction(s, { type: 'scene.store', args: {} });
    const scene = s.scenes[0];
    s = { ...s, channels: s.channels.map((c) => ({ ...c, faderDb: -30 })) };
    s.channels[1] = { ...s.channels[1], recallSafe: true };
    s = applyScene(s, scene);
    expect(s.channels[0].faderDb).toBe(-12);
    expect(s.channels[1].faderDb).toBe(-30);
    s = { ...s, sceneScope: { ...s.sceneScope, channels: false }, channels: s.channels.map((c) => ({ ...c, faderDb: -40 })) };
    s = applyScene(s, scene);
    expect(s.channels[0].faderDb).toBe(-40);
  });

  it('next/prev steps through the list', () => {
    let s = defaultState();
    s = runActions(s, [{ type: 'scene.store', args: {} }, { type: 'scene.store', args: {} }]);
    s = runAction(s, { type: 'scene.prev', args: {} });
    expect(s.currentScene).toBe(s.scenes[0].id);
    s = runAction(s, { type: 'scene.next', args: {} });
    expect(s.currentScene).toBe(s.scenes[1].id);
    expect(takeSnapshot(s).channels.length).toBe(64);
  });
});

describe('show files', () => {
  it('older shows get defaults for fields added later', () => {
    const s = defaultState();
    const { truePeakCeiling: _t, ...old } = s;
    expect(parseShow(serializeShow(old as typeof s)).truePeakCeiling).toBe(-1);
  });

  it('round-trip keeps -inf faders', () => {
    const s = defaultState();
    const back = parseShow(serializeShow(s));
    expect(back.channels[10].faderDb).toBe(-Infinity);
    expect(back.channels[0].faderDb).toBe(-12);
  });
});

describe('DCAs control level and mute (what the engine gets)', () => {
  it('a DCA fader offsets its channels; a DCA mute silences them', async () => {
    const { buildMixPlan } = await import('./plan');
    const { dbToGain } = await import('./mix');
    let s = defaultState();
    s = { ...s, channels: s.channels.map((c) => (c.id === 'ch1' ? { ...c, faderDb: 0, dcas: ['dca1'], mute: false, muteGroups: [] } : c)) };
    const post = (st: typeof s) => buildMixPlan(st).channels[0].post;
    const unity = post(s);
    expect(unity).toBeGreaterThan(0);
    s = runAction(s, { type: 'dca.fader.set', args: { id: 'dca1', db: -10 } });
    expect(post(s)).toBeCloseTo(unity * dbToGain(-10), 4);
    s = runAction(s, { type: 'dca.mute.toggle', args: { id: 'dca1' } });
    expect(post(s)).toBe(0);
  });
  it('buses (groups, auxes, FX returns) can be in a DCA too: level and mute follow it', async () => {
    const { buildMixPlan } = await import('./plan');
    const { dbToGain } = await import('./mix');
    let s = defaultState();
    s = { ...s, buses: s.buses.map((b) => (b.id === 'bus2' ? { ...b, created: true, faderDb: 0, mute: false, muteGroups: [], dcas: ['dca2'] } : b)) };
    const out = (st: typeof s) => buildMixPlan(st).buses.find((b) => b.id === 'bus2')!.out;
    const unity = out(s);
    expect(unity).toBeCloseTo(1, 4);
    s = runAction(s, { type: 'dca.fader.set', args: { id: 'dca2', db: -6 } });
    expect(out(s)).toBeCloseTo(dbToGain(-6), 4);
    s = runAction(s, { type: 'dca.mute.toggle', args: { id: 'dca2' } });
    expect(out(s)).toBe(0);
  });

  it('a scene recalls which DCAs a bus is in', () => {
    let s = defaultState();
    s = { ...s, buses: s.buses.map((b) => (b.id === 'bus2' ? { ...b, dcas: ['dca1'] } : b)) };
    const scene = { id: 'sc', name: 'A', snapshot: takeSnapshot(s) } as any;
    s = { ...s, buses: s.buses.map((b) => (b.id === 'bus2' ? { ...b, dcas: [] } : b)) };
    s = applyScene(s, scene);
    expect(s.buses.find((b) => b.id === 'bus2')!.dcas).toEqual(['dca1']);
  });
});

describe('gain is outside scene scope', () => {
  it('recalling a scene leaves every gain where it is (polarity and delay still recall)', () => {
    let s = defaultState();
    s = { ...s, channels: s.channels.map((c) => (c.id === 'ch1' ? { ...c, gainDb: 10, phaseInvert: false } : c)) };
    const scene = { id: 'sc', name: 'Worship', snapshot: takeSnapshot(s) } as any;
    // line check moved the gain this week; someone flipped the polarity
    s = { ...s, channels: s.channels.map((c) => (c.id === 'ch1' ? { ...c, gainDb: 16, phaseInvert: true } : c)) };
    const after = applyScene(s, scene).channels[0];
    expect(after.gainDb).toBe(16);
    expect(after.phaseInvert).toBe(false);
  });
});
