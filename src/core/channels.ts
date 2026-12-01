// Adding a channel strip from scratch: a new input channel, on the page you're looking at.

import { LAYER_SLOTS, makeChannel, newId, PALETTE } from './defaults';
import { addToPage, focusedLayerId } from './layers';
import type { Channel, ConsoleState, StripRef } from './types';

/** The engine mixes at most this many channels. */
export const MAX_CHANNELS = 64;

const onAPage = (s: Pick<ConsoleState, 'layers'>, id: string) => s.layers.some((l) => l.slots.some((r) => r?.kind === 'channel' && r.id === id));
/** A channel nobody has set up: default name, no source, no plugins, on no page. */
const isSpare = (s: Pick<ConsoleState, 'layers' | 'clips'>, c: Channel) =>
  /^Ch \d+$/.test(c.name) && c.source.kind === 'none' && !c.inserts.length && !s.clips.some((k) => k.trackId === c.id) && !onAPage(s, c.id);

export interface NewChannel {
  name?: string;
  stereo?: boolean;
  color?: string;
}

/**
 * A new channel strip: a new channel (up to 64), else a spare one nobody has set up. It goes on the
 * page in focus if there's room, else the next page with room, else a new page. Fader down (a new
 * strip never surprises the mix), assigned to Main LR. Returns the patch and the channel id (null =
 * every channel is in use).
 */
export function addChannel(s: ConsoleState, opts: NewChannel = {}): { patch: Partial<ConsoleState>; id: string | null } {
  let channels = s.channels;
  let ch: Channel | undefined;
  if (channels.length < MAX_CHANNELS) {
    const n = Math.max(0, ...channels.map((c) => Number(c.id.replace(/^ch/, '')) || 0)) + 1;
    ch = makeChannel(n);
    channels = [...channels, ch];
  } else {
    ch = channels.find((c) => isSpare(s, c));
    if (!ch) return { patch: {}, id: null };
  }
  const id = ch.id;
  const fresh: Channel = {
    ...makeChannel(Number(id.replace(/^ch/, ''))),
    name: opts.name?.trim() || `Ch ${id.replace(/^ch/, '')}`,
    stereo: !!opts.stereo,
    color: opts.color ?? PALETTE[8],
  };
  channels = channels.map((c) => (c.id === id ? fresh : c));

  // a place on a page: the one in focus, else the next with room, else a new page
  const ref: StripRef = { kind: 'channel', id };
  let layers = s.layers.slice();
  const focus = focusedLayerId(s);
  const order = [layers.findIndex((l) => l.id === focus), ...layers.map((_, i) => i)].filter((i, k, a) => i >= 0 && a.indexOf(i) === k);
  const li = order.find((i) => layers[i].slots.includes(null));
  let page = focus;
  if (li !== undefined) {
    layers[li] = { ...layers[li], slots: addToPage(layers[li].slots, ref) };
    page = layers[li].id;
  } else {
    page = newId('L');
    const slots: (StripRef | null)[] = Array(LAYER_SLOTS).fill(null);
    slots[0] = ref;
    layers = [...layers, { id: page, name: `Inputs ${layers.length + 1}`, slots }];
  }
  const showPage = s.bankLayout === 'split' && s.focusBank === 'B' ? { currentLayerB: page } : { currentLayer: page };
  return { patch: { channels, layers, ...showPage, selected: ref }, id };
}
