// OSC control (Bitfocus Companion, TouchOSC, QLab, a Stream Deck through Companion).
// The engine listens on a UDP port (Setup → OSC) and passes every message here.
//
// Addresses (n counts from 1; a value of 1 / 0 sets, no value toggles):
//   /merge/go                     fire the standby cue          /merge/back   previous cue
//   /merge/cue <number|name>      recall a cue by its number (or name)
//   /merge/key/<n> [1|0]          user key n: 1 press, 0 release, no value = tap
//   /merge/ch/<n>/fader <dB>      also /merge/bus/<n>, /merge/dca/<n>, /merge/main
//   /merge/ch/<n>/level <0..1>    fader position (TouchOSC faders send 0..1)
//   /merge/ch/<n>/mute [1|0]
//   /merge/ch/<n>/solo [1|0]      channels only
//   /merge/play  /merge/stop  /merge/record  /merge/marker
//   /merge/plugins/bypass [1|0]   /merge/plugins/safe [1|0]   /merge/lock [1|0]
//   /merge/linecheck [1|0]        line check on / off (each channel sets its gain as it's checked)
//   /merge/dim [1|0]

import { faderPosToDb } from '../core/mix';
import type { ActionCall, ConsoleState } from '../core/types';

export interface OscResult {
  calls: ActionCall[];
  /** a user key to press (true) or release (false) */
  key?: { id: string; down: boolean | 'tap' };
}

const call = (type: string, args: ActionCall['args'] = {}): ActionCall => ({ type, args });
const flag = (args: unknown[]): boolean | undefined => {
  if (!args.length) return undefined;
  const v = args[0];
  return typeof v === 'string' ? !['0', 'off', 'false', ''].includes(v.toLowerCase()) : Number(v) > 0 || v === true;
};
/** a toggle action, or nothing when it's already as asked */
const setVia = (toggle: ActionCall, now: boolean, want: boolean | undefined) => (want === undefined || want !== now ? [toggle] : []);

/** What an OSC message does (pure: the caller dispatches it). Unknown addresses do nothing. */
export function oscCalls(s: ConsoleState, address: string, args: unknown[]): OscResult {
  const p = address.toLowerCase().replace(/\/+$/, '').split('/').filter(Boolean);
  if (p[0] !== 'merge') return { calls: [] };
  const [, a, b, c] = p;
  const num = (x: string | undefined) => (x && /^\d+$/.test(x) ? Number(x) : NaN);
  const on = flag(args);
  const value = Number(args[0]);

  switch (a) {
    case 'go':
      return { calls: [call('scene.next')] };
    case 'back':
      return { calls: [call('scene.prev')] };
    case 'cue': {
      const want = String(args[0] ?? b ?? '').trim().toLowerCase();
      const sc = s.scenes.find((x) => (x.cue ?? '').toLowerCase() === want) ?? s.scenes.find((x) => x.name.toLowerCase() === want) ?? s.scenes[num(want) - 1];
      return { calls: sc ? [call('scene.recall', { id: sc.id })] : [] };
    }
    case 'key': {
      const key = s.userKeys[num(b) - 1];
      if (!key) return { calls: [] };
      return { calls: [], key: { id: key.id, down: on === undefined ? 'tap' : on } };
    }
    case 'play':
      return { calls: s.transport.playing ? [] : [call('transport.toggle')] };
    case 'stop':
      return { calls: [call('transport.stop')] };
    case 'record':
      return { calls: [call('transport.record')] };
    case 'marker':
      return { calls: [call('marker.add')] };
    case 'plugins':
      if (b === 'bypass') return { calls: setVia(call('plugins.bypassAll'), !!s.pluginsBypassed, on) };
      if (b === 'safe') return { calls: setVia(call('plugins.safeMode'), !!s.safeMode, on) };
      return { calls: [] };
    case 'lock':
      return { calls: setVia(call('console.lock'), !!s.locked, on) };
    case 'talkback':
      return { calls: setVia(call('talkback.toggle'), s.talkback.active, on) };
    case 'dim':
      return { calls: setVia(call('monitor.dim'), s.monitor.dim, on) };
    case 'linecheck':
      return { calls: setVia(call('lineCheck.toggle'), !!s.lineCheckOn, on) };
  }

  // strips: /merge/ch/3/fader, /merge/main/mute
  const isMain = a === 'main';
  const what = isMain ? b : c;
  const idx = isMain ? 0 : num(b) - 1;
  const strip =
    a === 'ch' ? s.channels[idx] : a === 'bus' ? s.buses[idx] : a === 'dca' ? s.dcas[idx] : isMain ? s.main : undefined;
  if (!strip || !what) return { calls: [] };
  const id = 'id' in strip ? strip.id : '';
  const kind = a === 'ch' ? 'channel' : a;
  if (what === 'fader' || what === 'level') {
    if (!Number.isFinite(value)) return { calls: [] };
    const db = what === 'level' ? faderPosToDb(Math.max(0, Math.min(1, value))) : value;
    const dbArg = Number.isFinite(db) ? Math.max(-90, Math.min(10, db)) : -90;
    return { calls: [call(`${kind}.fader.set`, isMain ? { db: dbArg } : { id, db: dbArg })] };
  }
  if (what === 'mute') {
    if (a === 'ch' && on !== undefined) return { calls: [call('channel.mute.set', { id, on })] };
    return { calls: setVia(call(`${kind}.mute.toggle`, isMain ? {} : { id }), strip.mute, on) };
  }
  if (what === 'solo' && a === 'ch' && 'solo' in strip) return { calls: setVia(call('channel.solo.toggle', { id }), !!(strip as { solo?: boolean }).solo, on) };
  return { calls: [] };
}
