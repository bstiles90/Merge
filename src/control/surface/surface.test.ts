import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultState } from '../../core/defaults';
import { useConsole } from '../../core/store';
import { createHui } from './hui';
import { attachNative, receiveMidi } from './io';
import { createMackie, mackieResponse } from './mackie';
import { buildView, surfaceStrips, turnVpot } from './model';
import { loadSurfaceSettings, useSurfaceLive } from './surfaces';
import { meterSegments, shortName } from './types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Mackie Control', () => {
  const mcu = createMackie();
  it('decodes faders, buttons, v-pots, touch, transport, banks', () => {
    expect(mcu.decode([0xe2, 0x7f, 0x7f])).toEqual([{ kind: 'fader', strip: 2, value: 1 }]);
    expect(mcu.decode([0xe8, 0, 0])).toEqual([{ kind: 'fader', strip: 8, value: 0 }]);
    expect(mcu.decode([0x90, 0x12, 0x7f])).toEqual([{ kind: 'button', strip: 2, button: 'mute', down: true }]);
    expect(mcu.decode([0x90, 0x0b, 0x00])).toEqual([{ kind: 'button', strip: 3, button: 'solo', down: false }]);
    expect(mcu.decode([0x90, 0x19, 0x7f])[0]).toMatchObject({ button: 'select', strip: 1 });
    expect(mcu.decode([0xb0, 0x13, 0x03])).toEqual([{ kind: 'vpot', strip: 3, delta: 3 }]);
    expect(mcu.decode([0xb0, 0x13, 0x42])).toEqual([{ kind: 'vpot', strip: 3, delta: -2 }]);
    expect(mcu.decode([0x90, 0x69, 0x7f])).toEqual([{ kind: 'touch', strip: 1, on: true }]);
    expect(mcu.decode([0x90, 0x5e, 0x7f])).toEqual([{ kind: 'transport', key: 'play', down: true }]);
    expect(mcu.decode([0x90, 0x2f, 0x7f])).toEqual([{ kind: 'nav', key: 'bankRight', down: true }]);
    expect(mcu.decode([0x90, 0x36, 0x7f])).toEqual([{ kind: 'fkey', n: 0, down: true }]);
  });
  it('answers the connection challenge', () => {
    const q = [0xf0, 0, 0, 0x66, 0x14, 0x01, 1, 2, 3, 4, 5, 6, 7, 0x10, 0x20, 0x30, 0x40, 0xf7];
    const [ev] = mcu.decode(q);
    expect(ev.kind).toBe('reply');
    const msg = (ev as { msg: number[] }).msg;
    expect(msg.slice(0, 13)).toEqual([0xf0, 0, 0, 0x66, 0x14, 0x02, 1, 2, 3, 4, 5, 6, 7]);
    expect(msg.slice(13, 17)).toEqual(mackieResponse([0x10, 0x20, 0x30, 0x40]));
    expect(msg.slice(13, 17).every((b) => b >= 0 && b < 0x80)).toBe(true);
    expect(msg[17]).toBe(0xf7);
  });
  it('renders faders, LEDs and both display lines', () => {
    const s = defaultState();
    s.channels[0].name = 'Kick In';
    s.channels[0].mute = true;
    const view = buildView(s, [{ kind: 'channel', id: s.channels[0].id }, null, null, null, null, null, null, null], 'pan');
    const fb = mcu.render(view);
    expect(fb.get('mute0')).toEqual([0x90, 0x10, 0x7f]);
    expect(fb.get('mute1')).toEqual([0x90, 0x11, 0]);
    const lcd = fb.get('lcd0')!;
    expect(lcd.slice(0, 7)).toEqual([0xf0, 0, 0, 0x66, 0x14, 0x12, 0]);
    expect(lcd.length).toBe(7 + 56 + 1);
    expect(String.fromCharCode(...lcd.slice(7, 13))).toBe('KickIn');
    expect(fb.get('lcd1')![6]).toBe(56);
    expect(fb.get('ring0')).toEqual([0xb0, 0x30, 6]); // centre pan
  });
  it('the extender has its own display id and no master section', () => {
    const xt = createMackie({ extender: true });
    const fb = xt.render(buildView(defaultState(), Array(8).fill(null), 'pan'));
    expect(fb.get('lcd0')![4]).toBe(0x15);
    expect(fb.has('master')).toBe(false);
  });
});

describe('HUI', () => {
  it('decodes zone/port switches, 14-bit faders, v-pots, pings', () => {
    const hui = createHui();
    expect(hui.decode([0x90, 0, 0x7f])).toEqual([{ kind: 'alive' }]);
    expect(hui.decode([0xb0, 0x0f, 0x02])).toEqual([]);
    expect(hui.decode([0xb0, 0x2f, 0x42])).toEqual([{ kind: 'button', strip: 2, button: 'mute', down: true }]);
    expect(hui.decode([0xb0, 0x2f, 0x02])).toEqual([{ kind: 'button', strip: 2, button: 'mute', down: false }]);
    hui.decode([0xb0, 0x0f, 0x05]);
    expect(hui.decode([0xb0, 0x2f, 0x40])).toEqual([{ kind: 'touch', strip: 5, on: true }]);
    hui.decode([0xb0, 0x0f, 0x0e]);
    expect(hui.decode([0xb0, 0x2f, 0x44])).toEqual([{ kind: 'transport', key: 'play', down: true }]);
    hui.decode([0xb0, 0x0f, 0x0a]);
    expect(hui.decode([0xb0, 0x2f, 0x43])).toEqual([{ kind: 'nav', key: 'bankRight', down: true }]);
    expect(hui.decode([0xb0, 0x03, 0x7f])).toEqual([]);
    expect(hui.decode([0xb0, 0x23, 0x7f])).toEqual([{ kind: 'fader', strip: 3, value: 1 }]);
    expect(hui.decode([0xb0, 0x41, 0x43])).toEqual([{ kind: 'vpot', strip: 1, delta: 3 }]);
    expect(hui.decode([0xb0, 0x41, 0x02])).toEqual([{ kind: 'vpot', strip: 1, delta: -2 }]);
  });
  it('renders scribble strips, LEDs (zone then port) and pings', () => {
    const hui = createHui();
    const s = defaultState();
    s.channels[0].name = 'Lead Vocal';
    s.channels[0].solo = true;
    const fb = hui.render(buildView(s, [{ kind: 'channel', id: s.channels[0].id }, ...Array(7).fill(null)], 'pan'));
    expect(fb.get('solo0')).toEqual([0xb0, 0x0c, 0, 0xb0, 0x2c, 0x43]);
    const name = fb.get('name0')!;
    expect(name.slice(0, 8)).toEqual([0xf0, 0, 0, 0x66, 0x05, 0x00, 0x10, 0]);
    expect(String.fromCharCode(...name.slice(8, 12))).toBe('LdVc');
    expect(hui.keepAlive()).toEqual([[0x90, 0, 0]]);
    expect(hui.meters([[0, -120]])).toEqual([[0xa0, 0, 12], [0xa0, 0, 0x10]]);
  });
});

describe('surface model', () => {
  it('lists the strips on the pages, each once, Main LR left to the master fader', () => {
    const s = defaultState();
    const list = surfaceStrips(s);
    expect(list.length).toBeGreaterThan(8);
    expect(list.some((r) => r.kind === 'main')).toBe(false);
    expect(new Set(list.map((r) => JSON.stringify(r))).size).toBe(list.length);
  });
  it('v-pots turn pan and gain within range', () => {
    expect(turnVpot({ name: '', faderDb: 0, mute: false, solo: false, rec: false, pan: 0.99 }, 'pan', 5)).toEqual({ pan: 1 });
    expect(turnVpot({ name: '', faderDb: 0, mute: false, solo: false, rec: false, gainDb: 0 }, 'gain', -3)).toEqual({ gainDb: -1.5 });
    expect(turnVpot({ name: '', faderDb: 0, mute: false, solo: false, rec: false }, 'pan', 1)).toBeNull();
  });
  it('meter segments and short names', () => {
    expect(meterSegments(-120)).toBe(0);
    expect(meterSegments(0)).toBe(12);
    expect(meterSegments(-12)).toBe(6);
    expect(shortName('Kick In', 6)).toBe('KickIn');
    expect(shortName('Bass', 6)).toBe('Bass');
  });
});

describe('a Mackie surface driving the console', () => {
  const sent: number[][] = [];
  beforeAll(() => {
    useConsole.getState().loadShow(defaultState());
    attachNative((m: any) => {
      if (m.type === 'midi.out' && m.port === 'X-Touch') sent.push(...m.msgs);
    });
    loadSurfaceSettings(JSON.stringify({ surfaces: [{ id: 's1', name: 'X-Touch', protocol: 'mackie', input: 'X-Touch', output: 'X-Touch', position: 0, enabled: true }], followPage: false }));
  });
  afterAll(() => attachNative(null));
  const ch = (i: number) => useConsole.getState().channels.find((c) => c.id === (surfaceStrips(useConsole.getState())[i] as { id: string }).id)!;

  it('greets the surface and shows the first strips', async () => {
    await sleep(30);
    expect(sent.some((m) => m[0] === 0xf0 && m[5] === 0x00)).toBe(true); // device query
    const lcd = sent.find((m) => m[0] === 0xf0 && m[5] === 0x12 && m[6] === 0)!;
    expect(String.fromCharCode(...lcd.slice(7, 13)).trim().length).toBeGreaterThan(0);
  });

  it('a fader move sets the channel; a mute press toggles it', () => {
    receiveMidi('X-Touch', [[0xe0, 0x00, 0x00]]);
    expect(ch(0).faderDb).toBe(-Infinity);
    receiveMidi('X-Touch', [[0xe0, 0x7f, 0x7f]]);
    expect(ch(0).faderDb).toBe(10);
    const before = ch(1).mute;
    receiveMidi('X-Touch', [[0x90, 0x11, 0x7f], [0x90, 0x11, 0x00]]);
    expect(ch(1).mute).toBe(!before);
  });

  it('console changes drive the motor fader and LEDs, except a fader being held', async () => {
    sent.length = 0;
    useConsole.getState().updateChannel(ch(2).id, { faderDb: -10, mute: true });
    await sleep(30);
    expect(sent.some((m) => m[0] === 0xe2)).toBe(true);
    expect(sent).toContainEqual([0x90, 0x12, 0x7f]);
    sent.length = 0;
    receiveMidi('X-Touch', [[0x90, 0x6a, 0x7f]]); // touch strip 3
    useConsole.getState().updateChannel(ch(2).id, { faderDb: -20 });
    await sleep(30);
    expect(sent.some((m) => m[0] === 0xe2)).toBe(false);
    receiveMidi('X-Touch', [[0x90, 0x6a, 0x00]]); // let go: the fader goes to the console's value
    await sleep(30);
    expect(sent.some((m) => m[0] === 0xe2)).toBe(true);
  });

  it('bank right moves to the next 8 strips', async () => {
    receiveMidi('X-Touch', [[0x90, 0x2f, 0x7f]]);
    expect(useSurfaceLive.getState().bank).toBe(8);
    receiveMidi('X-Touch', [[0x90, 0x2e, 0x7f]]);
    expect(useSurfaceLive.getState().bank).toBe(0);
  });

  it('answers the handshake on the same port', () => {
    sent.length = 0;
    receiveMidi('X-Touch', [[0xf0, 0, 0, 0x66, 0x14, 0x01, 1, 2, 3, 4, 5, 6, 7, 9, 9, 9, 9, 0xf7]]);
    expect(sent.some((m) => m[0] === 0xf0 && m[5] === 0x02)).toBe(true);
  });

  it('v-pot turns pan; push centres it', () => {
    receiveMidi('X-Touch', [[0xb0, 0x10, 0x05]]);
    expect(ch(0).pan).toBeCloseTo(0.1);
    receiveMidi('X-Touch', [[0x90, 0x20, 0x7f]]);
    expect(ch(0).pan).toBe(0);
  });
});
