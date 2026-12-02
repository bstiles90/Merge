// The console always has 64 channels. "+ Channel" sets up the next empty one: names it, makes it
// mono or stereo, and puts it on the page you're looking at.

import { LAYER_SLOTS, makeChannel, newId, PALETTE } from './defaults';
import { addToPage, focusedLayerId } from './layers';
import type { Channel, ConsoleState, StripRef } from './types';

export const MAX_CHANNELS = 64;

const onAPage = (s: Pick<ConsoleState, 'layers'>, id: string) => s.layers.some((l) => l.slots.some((r) => r?.kind === 'channel' && r.id === id));
/** A channel nobody has set up: default name, no input, no plugins, no recordings. */
export const isEmptyChannel = (s: Pick<ConsoleState, 'clips'>, c: Channel) =>
  /^Ch \d+$/.test(c.name) && c.source.kind === 'none' && !c.inserts.length && !s.clips.some((k) => k.trackId === c.id);

export interface NewChannel {
  name?: string;
  stereo?: boolean;
  color?: string;
}

/**
 * Set up the next empty channel (the lowest-numbered one; one that isn't on any page first). It
 * goes on the page in focus if there's room, else the next page with room, else a new page, and is
 * selected; fader down. Returns the patch and its id (null = all 64 are in use).
 */
export function addChannel(s: ConsoleState, opts: NewChannel = {}): { patch: Partial<ConsoleState>; id: string | null } {
  const empty = s.channels.filter((c) => isEmptyChannel(s, c));
  const ch = empty.find((c) => !onAPage(s, c.id)) ?? empty[0];
  if (!ch) return { patch: {}, id: null };
  const id = ch.id;
  const n = Number(id.replace(/^ch/, ''));
  const fresh: Channel = { ...makeChannel(n), name: opts.name?.trim() || `Ch ${n}`, stereo: !!opts.stereo, color: opts.color ?? PALETTE[8] };
  const channels = s.channels.map((c) => (c.id === id ? fresh : c));

  // on the page in focus (unless it's already on one there), else the next with room, else a new page
  const ref: StripRef = { kind: 'channel', id };
  let layers = s.layers.slice();
  const focus = focusedLayerId(s);
  const fi = layers.findIndex((l) => l.id === focus);
  let page = focus;
  if (fi >= 0 && layers[fi].slots.some((r) => r?.kind === 'channel' && r.id === id)) {
    // already showing where you are
  } else {
    const order = [fi, ...layers.map((_, i) => i)].filter((i, k, a) => i >= 0 && a.indexOf(i) === k);
    const li = order.find((i) => layers[i].slots.includes(null));
    if (li !== undefined) {
      layers[li] = { ...layers[li], slots: addToPage(layers[li].slots, ref) };
      page = layers[li].id;
    } else {
      page = newId('L');
      const slots: (StripRef | null)[] = Array(LAYER_SLOTS).fill(null);
      slots[0] = ref;
      layers = [...layers, { id: page, name: `Inputs ${layers.length + 1}`, slots }];
    }
  }
  const showPage = s.bankLayout === 'split' && s.focusBank === 'B' ? { currentLayerB: page } : { currentLayer: page };
  return { patch: { channels, layers, ...showPage, selected: ref }, id };
}

/** The channels listed in routing, scenes and recall safes: the ones in use, unless unused ones
 *  are switched on (Show unused). All 64 always exist; this only hides the empty ones. */
export function visibleChannels(s: Pick<ConsoleState, 'channels' | 'clips' | 'showUnusedChannels'>): Channel[] {
  return s.showUnusedChannels ? s.channels : s.channels.filter((c) => !isEmptyChannel(s, c));
}

/** Reset a channel strip: plugins, gain, polarity, delay, pan, fader, mute, sends, routing,
 *  groups and safes back to a fresh channel. Its name, colour, input and mono / stereo stay (a
 *  headset mic stays patched and labelled, ready to be set up again). */
export function resetChannel(ch: Channel): Channel {
  const fresh = makeChannel(Number(ch.id.replace(/^ch/, '')));
  return { ...fresh, name: ch.name, color: ch.color, source: ch.source, ...(ch.stereo ? { stereo: true } : {}), inputMode: ch.inputMode };
}

/** Clear a channel completely: back to an empty, unused channel (hidden until Show unused). */
export const clearChannel = (ch: Channel): Channel => makeChannel(Number(ch.id.replace(/^ch/, '')));

/** Set a channel's gain and move it by the same amount in every stored scene, so a recall never
 *  brings back last week's gain and any differences between scenes are kept (line check: the
 *  preamps moved, so the whole gain structure moves with them). */
export function setGainEverywhere(s: Pick<ConsoleState, 'channels' | 'scenes'>, id: string, gainDb: number): Pick<ConsoleState, 'channels' | 'scenes'> {
  const cur = s.channels.find((c) => c.id === id);
  if (!cur) return { channels: s.channels, scenes: s.scenes };
  const delta = gainDb - cur.gainDb;
  const shift = (c: Channel) => (c.id === id ? { ...c, gainDb: Math.round((c.gainDb + delta) * 10) / 10 } : c);
  return {
    channels: s.channels.map((c) => (c.id === id ? { ...c, gainDb } : c)),
    scenes: s.scenes.map((sc) => (sc.snapshot.channels.some((c) => c.id === id) ? { ...sc, snapshot: { ...sc.snapshot, channels: sc.snapshot.channels.map(shift) } } : sc)),
  };
}
