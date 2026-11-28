// Control surfaces: what a surface reports (events) and what it shows (view), independent of
// the protocol (Mackie Control, HUI) that carries them.

export type StripButton = 'mute' | 'solo' | 'select' | 'rec';
export type NavKey = 'bankLeft' | 'bankRight' | 'chanLeft' | 'chanRight';
export type TransportKey = 'play' | 'stop' | 'record' | 'rewind' | 'ffwd' | 'rtz' | 'loop';
export type VpotMode = 'pan' | 'gain';

/** Something the operator did on the surface. `strip` is 0-7 on the unit, 8 = master fader. */
export type SurfaceEvent =
  | { kind: 'fader'; strip: number; value: number } // 0..1 fader position
  | { kind: 'touch'; strip: number; on: boolean }
  | { kind: 'vpot'; strip: number; delta: number } // detents, + = clockwise
  | { kind: 'vpotPush'; strip: number }
  | { kind: 'button'; strip: number; button: StripButton; down: boolean }
  | { kind: 'nav'; key: NavKey; down: boolean }
  | { kind: 'transport'; key: TransportKey; down: boolean }
  | { kind: 'assign'; mode: VpotMode; down: boolean }
  | { kind: 'fkey'; n: number; down: boolean } // F1.. → user keys
  | { kind: 'alive' } // HUI ping answer
  | { kind: 'reply'; msg: number[] }; // send this straight back (Mackie handshake)

export interface StripView {
  present: boolean;
  name: string;
  /** second display line, e.g. "-6.0" or "L42" */
  value: string;
  fader: number; // 0..1
  mute: boolean;
  solo: boolean;
  select: boolean;
  rec: boolean;
  /** v-pot ring: pan -1..1 (dot) or a level 0..1 (fill) */
  ring: { kind: 'pan' | 'level'; v: number };
}

export interface SurfaceView {
  strips: StripView[]; // 8
  master: number; // 0..1
  playing: boolean;
  recording: boolean;
  loop: boolean;
  mode: VpotMode;
}

/** Messages that set the surface to a view, keyed so only changes need sending. */
export type Feedback = Map<string, number[]>;

export interface Protocol {
  /** Decode one incoming message (may need state across messages: HUI zone/port, fader halves). */
  decode(msg: number[]): SurfaceEvent[];
  /** Everything that sets the surface's faders, lights, rings and displays. */
  render(view: SurfaceView): Feedback;
  /** Meter levels (dBFS per strip, L and R); sent every ~100 ms, meters fall on their own. */
  meters(db: [number, number][]): number[][];
  /** Sent once when the surface is opened (wake / handshake), and every second (keep-alive). */
  hello(): number[][];
  keepAlive(): number[][];
}

/** dBFS → 0..12 meter segments (the scale Mackie and HUI meters use, roughly). */
export function meterSegments(db: number): number {
  const steps = [-60, -50, -40, -30, -20, -14, -10, -8, -6, -4, -2, 0];
  let n = 0;
  for (const s of steps) if (db >= s) n++;
  return n;
}

/** Fit text to a display cell (ASCII only). */
export function cell(text: string, width: number): number[] {
  const t = text.normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
  const out: number[] = [];
  for (let i = 0; i < width; i++) out.push(i < t.length ? t.charCodeAt(i) : 0x20);
  return out;
}

/** Short names for small displays: "Lead Vocal" → "LdVocl" style abbreviation when needed. */
export function shortName(name: string, width: number): string {
  const n = name.trim();
  if (n.length <= width) return n;
  const compact = n.replace(/\s+/g, '');
  if (compact.length <= width) return compact;
  // drop vowels after each word's first letter, then cut
  const squeezed = n
    .split(/\s+/)
    .map((w) => w[0] + w.slice(1).replace(/[aeiou]/gi, ''))
    .join('');
  return squeezed.slice(0, width);
}
