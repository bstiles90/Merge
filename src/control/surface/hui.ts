// HUI: the Mackie/Digidesign protocol Pro Tools surfaces speak (and most controllers' "HUI mode").
//
//  keep-alive: host sends 90 00 00 every second, the surface answers 90 00 7F (it goes "offline"
//              without pings)
//  switches: surface sends B0 0F <zone>, B0 2F <port | 0x40 when pressed>; host lights LEDs with
//            B0 0C <zone>, B0 2C <port | 0x40 on>
//  faders: B0 0<z> <hi>, B0 2<z> <lo> (14-bit, both directions); touch = zone z, port 0
//  v-pots: B0 4<z> relative (bit 6 = clockwise); rings: B0 1<z> <0..11 position>
//  meters: A0 <strip> <side<<4 | 0..12>; scribble strips: F0 00 00 66 05 00 10 <strip> <4 chars> F7

import { cell, meterSegments, shortName, type Feedback, type Protocol, type StripButton, type SurfaceEvent, type SurfaceView, type TransportKey } from './types';

// strip zones 0-7: port → function
const STRIP_PORTS: Record<number, StripButton | 'touch' | 'vsel'> = { 0: 'touch', 1: 'select', 2: 'mute', 3: 'solo', 5: 'vsel', 7: 'rec' };
const Z = { chanSel: 0x0a, assign1: 0x0b, transport: 0x0e, transport2: 0x0f } as const;
const TRANSPORT: Record<number, TransportKey> = { 1: 'rewind', 2: 'ffwd', 3: 'stop', 4: 'play', 5: 'record' };

export function createHui(): Protocol {
  let zone = -1;
  const faderHi: number[] = Array(8).fill(0);

  const ledMsgs = (z: number, port: number, on: boolean) => [
    [0xb0, 0x0c, z],
    [0xb0, 0x2c, port | (on ? 0x40 : 0)],
  ];

  return {
    decode(m) {
      const [st, d1 = 0, d2 = 0] = m;
      const ev: SurfaceEvent[] = [];
      if (st === 0x90 && d1 === 0 && d2 === 0x7f) return [{ kind: 'alive' }];
      if ((st & 0xf0) !== 0xb0) return ev;
      if (d1 <= 0x07) faderHi[d1] = d2; // fader, high 7 bits (low half follows)
      else if (d1 >= 0x20 && d1 <= 0x27) ev.push({ kind: 'fader', strip: d1 - 0x20, value: ((faderHi[d1 - 0x20] << 7) | d2) / 16383 });
      else if (d1 >= 0x40 && d1 <= 0x47) ev.push({ kind: 'vpot', strip: d1 - 0x40, delta: d2 & 0x40 ? d2 & 0x3f : -(d2 & 0x3f) });
      else if (d1 === 0x0f) zone = d2;
      else if (d1 === 0x2f && zone >= 0) {
        const port = d2 & 0x0f;
        const down = (d2 & 0x40) !== 0;
        if (zone <= 7) {
          const fn = STRIP_PORTS[port];
          if (fn === 'touch') ev.push({ kind: 'touch', strip: zone, on: down });
          else if (fn === 'vsel') down && ev.push({ kind: 'vpotPush', strip: zone });
          else if (fn) ev.push({ kind: 'button', strip: zone, button: fn, down });
        } else if (zone === Z.chanSel) {
          const key = (['chanLeft', 'bankLeft', 'chanRight', 'bankRight'] as const)[port];
          if (key) ev.push({ kind: 'nav', key, down });
        } else if (zone === Z.assign1) {
          if (port === 2) ev.push({ kind: 'assign', mode: 'pan', down });
          if (port === 1) ev.push({ kind: 'assign', mode: 'gain', down }); // "input"
        } else if (zone === Z.transport) {
          if (TRANSPORT[port]) ev.push({ kind: 'transport', key: TRANSPORT[port], down });
        } else if (zone === Z.transport2) {
          if (port === 0) ev.push({ kind: 'transport', key: 'rtz', down });
          if (port === 3) ev.push({ kind: 'transport', key: 'loop', down });
        }
      }
      return ev;
    },

    render(v: SurfaceView) {
      const f: Feedback = new Map();
      v.strips.forEach((s, i) => {
        const pos = Math.round(Math.max(0, Math.min(1, s.present ? s.fader : 0)) * 16383);
        f.set(`fader${i}`, [0xb0, i, pos >> 7, 0xb0, 0x20 + i, pos & 0x7f]);
        const leds: [string, number, boolean][] = [['select', 1, s.select], ['mute', 2, s.mute], ['solo', 3, s.solo], ['rec', 7, s.rec]];
        for (const [k, port, on] of leds) f.set(`${k}${i}`, ledMsgs(i, port, s.present && on).flat());
        const ring = !s.present ? 0 : s.ring.kind === 'pan' ? 1 + Math.round(((s.ring.v + 1) / 2) * 10) : 0x20 | Math.round(Math.max(0, Math.min(1, s.ring.v)) * 11);
        f.set(`ring${i}`, [0xb0, 0x10 + i, ring]);
        f.set(`name${i}`, [0xf0, 0, 0, 0x66, 0x05, 0x00, 0x10, i, ...cell(s.present ? shortName(s.name, 4) : '', 4), 0xf7]);
      });
      f.set('play', ledMsgs(Z.transport, 4, v.playing).flat());
      f.set('record', ledMsgs(Z.transport, 5, v.recording).flat());
      f.set('stop', ledMsgs(Z.transport, 3, !v.playing && !v.recording).flat());
      f.set('loop', ledMsgs(Z.transport2, 3, v.loop).flat());
      f.set('aPan', ledMsgs(Z.assign1, 2, v.mode === 'pan').flat());
      f.set('aInput', ledMsgs(Z.assign1, 1, v.mode === 'gain').flat());
      return f;
    },

    meters(db) {
      const out: number[][] = [];
      db.slice(0, 8).forEach(([l, r], i) => {
        out.push([0xa0, i, meterSegments(l)]);
        out.push([0xa0, i, 0x10 | meterSegments(r)]);
      });
      return out;
    },

    hello: () => [[0x90, 0x00, 0x00]],
    keepAlive: () => [[0x90, 0x00, 0x00]],
  };
}

/** HUI feedback entries hold several 3-byte messages back to back: split them for sending. */
export function splitMessages(bytes: number[]): number[][] {
  if (bytes[0] === 0xf0) return [bytes];
  const out: number[][] = [];
  for (let i = 0; i < bytes.length; i += 3) out.push(bytes.slice(i, i + 3));
  return out;
}
