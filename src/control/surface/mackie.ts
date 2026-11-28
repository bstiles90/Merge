// Mackie Control Universal (MCU) and its extender (XT): the protocol Behringer X-Touch, iCON
// Platform, PreSonus FaderPort 8/16, SSL UF8, Mackie MCU Pro and most DAW controllers speak in
// "MC" mode.
//
//  faders: pitch bend on MIDI channel 1-8 (strips), 9 (master), 14-bit; touch = notes 0x68-0x70
//  buttons: note on (vel 0x7F press / 0 release), LEDs: the same notes back (0x7F on / 0 off)
//  v-pots: CC 0x10-0x17 relative (bit 6 = counter-clockwise); rings: CC 0x30-0x37
//  display: sysex F0 00 00 66 <14 MCU | 15 XT> 12 <offset> <text> F7, 2 lines x 56 characters
//  meters: channel pressure D0 <strip<<4 | 0..12>

import { cell, meterSegments, shortName, type Feedback, type Protocol, type SurfaceEvent, type SurfaceView, type TransportKey } from './types';

const N = {
  rec: 0x00,
  solo: 0x08,
  mute: 0x10,
  select: 0x18,
  vpotPush: 0x20,
  assignTrack: 0x28,
  assignSend: 0x29,
  assignPan: 0x2a,
  bankLeft: 0x2e,
  bankRight: 0x2f,
  chanLeft: 0x30,
  chanRight: 0x31,
  f1: 0x36,
  cycle: 0x56,
  rewind: 0x5b,
  ffwd: 0x5c,
  stop: 0x5d,
  play: 0x5e,
  record: 0x5f,
  touch: 0x68,
} as const;

const TRANSPORT: Record<number, TransportKey> = { [N.rewind]: 'rewind', [N.ffwd]: 'ffwd', [N.stop]: 'stop', [N.play]: 'play', [N.record]: 'record', [N.cycle]: 'loop' };

/** The host's answer to the surface's connection challenge (as Logic and Ardour compute it). */
export function mackieResponse(l: number[]): number[] {
  return [
    0x7f & (l[0] + (l[1] ^ 0xa) - l[3]),
    0x7f & ((l[2] >> 4) ^ (l[0] + l[3])),
    0x7f & ((l[3] - (l[2] << 2)) ^ (l[0] | l[1])),
    0x7f & (l[1] - l[2] + (0xf0 ^ (l[3] << 4))),
  ];
}

export function createMackie(opts: { extender?: boolean } = {}): Protocol {
  const dev = opts.extender ? 0x15 : 0x14;
  const relative = (v: number) => (v & 0x40 ? -(v & 0x3f) : v & 0x3f);
  const led = (note: number, on: boolean) => [0x90, note, on ? 0x7f : 0];

  return {
    decode(m) {
      const [st, d1 = 0, d2 = 0] = m;
      const type = st & 0xf0;
      const ev: SurfaceEvent[] = [];
      if (st === 0xf0) {
        // F0 00 00 66 <dev> 01 <serial x7> <challenge x4> F7: the surface asks the host to identify
        if (m[1] === 0 && m[2] === 0 && m[3] === 0x66 && m[5] === 0x01 && m.length >= 18) {
          const serial = m.slice(6, 13);
          ev.push({ kind: 'reply', msg: [0xf0, 0, 0, 0x66, m[4], 0x02, ...serial, ...mackieResponse(m.slice(13, 17)), 0xf7] });
        }
        return ev;
      }
      if (type === 0xe0) {
        const ch = st & 0x0f;
        if (ch <= 8) ev.push({ kind: 'fader', strip: ch, value: ((d2 << 7) | d1) / 16383 });
        return ev;
      }
      if (type === 0xb0) {
        if (d1 >= 0x10 && d1 <= 0x17) ev.push({ kind: 'vpot', strip: d1 - 0x10, delta: relative(d2) });
        return ev;
      }
      if (type !== 0x90 && type !== 0x80) return ev;
      const down = type === 0x90 && d2 > 0;
      const n = d1;
      if (n < 0x20) {
        const button = n < 0x08 ? 'rec' : n < 0x10 ? 'solo' : n < 0x18 ? 'mute' : 'select';
        ev.push({ kind: 'button', strip: n & 7, button, down });
      } else if (n < 0x28) {
        if (down) ev.push({ kind: 'vpotPush', strip: n - 0x20 });
      } else if (n === N.assignPan) ev.push({ kind: 'assign', mode: 'pan', down });
      else if (n === N.assignTrack || n === N.assignSend) ev.push({ kind: 'assign', mode: 'gain', down });
      else if (n === N.bankLeft) ev.push({ kind: 'nav', key: 'bankLeft', down });
      else if (n === N.bankRight) ev.push({ kind: 'nav', key: 'bankRight', down });
      else if (n === N.chanLeft) ev.push({ kind: 'nav', key: 'chanLeft', down });
      else if (n === N.chanRight) ev.push({ kind: 'nav', key: 'chanRight', down });
      else if (n >= N.f1 && n < N.f1 + 8) ev.push({ kind: 'fkey', n: n - N.f1, down });
      else if (TRANSPORT[n]) ev.push({ kind: 'transport', key: TRANSPORT[n], down });
      else if (n >= N.touch && n <= N.touch + 8) ev.push({ kind: 'touch', strip: n - N.touch, on: down });
      return ev;
    },

    render(v: SurfaceView) {
      const f: Feedback = new Map();
      const top: number[] = [];
      const bottom: number[] = [];
      v.strips.forEach((s, i) => {
        const pos = Math.round(Math.max(0, Math.min(1, s.present ? s.fader : 0)) * 16383);
        f.set(`fader${i}`, [0xe0 | i, pos & 0x7f, pos >> 7]);
        f.set(`mute${i}`, led(N.mute + i, s.present && s.mute));
        f.set(`solo${i}`, led(N.solo + i, s.present && s.solo));
        f.set(`select${i}`, led(N.select + i, s.present && s.select));
        f.set(`rec${i}`, led(N.rec + i, s.present && s.rec));
        // ring: pan = single dot 1..11 (6 = centre), level = fill from the left
        let ring = 0;
        if (s.present) {
          ring = s.ring.kind === 'pan' ? 0x00 | (1 + Math.round(((s.ring.v + 1) / 2) * 10)) : 0x20 | Math.round(Math.max(0, Math.min(1, s.ring.v)) * 11);
        }
        f.set(`ring${i}`, [0xb0, 0x30 + i, ring]);
        top.push(...cell(s.present ? shortName(s.name, 6) : '', 6), 0x20);
        bottom.push(...cell(s.present ? s.value : '', 6), 0x20);
      });
      f.set('lcd0', [0xf0, 0, 0, 0x66, dev, 0x12, 0, ...top, 0xf7]);
      f.set('lcd1', [0xf0, 0, 0, 0x66, dev, 0x12, 56, ...bottom, 0xf7]);
      if (!opts.extender) {
        const m = Math.round(Math.max(0, Math.min(1, v.master)) * 16383);
        f.set('master', [0xe8, m & 0x7f, m >> 7]);
        f.set('play', led(N.play, v.playing));
        f.set('record', led(N.record, v.recording));
        f.set('stop', led(N.stop, !v.playing && !v.recording));
        f.set('cycle', led(N.cycle, v.loop));
        f.set('aPan', led(N.assignPan, v.mode === 'pan'));
        f.set('aTrack', led(N.assignTrack, v.mode === 'gain'));
      }
      return f;
    },

    meters(db) {
      return db.slice(0, 8).map(([l, r], i) => [0xd0, (i << 4) | meterSegments(Math.max(l, r))]);
    },

    hello() {
      // device query (wakes surfaces that wait for a host), meters to "signal LED + meter" mode
      const out: number[][] = [[0xf0, 0, 0, 0x66, dev, 0x00, 0xf7]];
      for (let i = 0; i < 8; i++) out.push([0xf0, 0, 0, 0x66, dev, 0x20, i, 0x03, 0xf7]);
      return out;
    },
    keepAlive: () => [],
  };
}
