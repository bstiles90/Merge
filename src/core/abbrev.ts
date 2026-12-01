// Short plugin names for rack slots (one line, no "…"): "Trackspacer 2.5" -> "Trkspcr".
// Version numbers and format tags go first, then vowels inside words (the first letter of each
// word stays), "ck" -> "k" and doubled letters; very long multi-word names keep the first word
// and the initials of the rest. The full name is always in the tooltip and the inspector.

const FORMAT_TAG = /\s*\((m|s|mono|stereo|m>s|m->s|mono\/stereo)\)\s*$/i;
/** a version: "2.5", "v2", "V17", a lone digit ("Pro-Q 4"), "Mk II" - not a model number ("5420") */
const VERSION = /\s+(v\d+(\.\d+)*|\d{1,2}(\.\d+)+|\d|mk\s?[ivx\d]+)$/i;

function squeeze(word: string): string {
  if (word.length <= 4 || !/[a-z]/.test(word)) return word; // short words and ALL-CAPS (CLA, SSL) as they are
  const first = word[0];
  let rest = word.slice(1).replace(/ck/g, 'k').replace(/[aeiou]/g, '');
  rest = rest.replace(/(.)\1+/g, '$1'); // doubled letters once
  return first + rest;
}

export function abbreviatePlugin(name: string, max = 9): string {
  let s = name.replace(FORMAT_TAG, '').trim() || name;
  if (s.length <= max) return s;
  // versions off the end ("Trackspacer 2.5", "Pro-Q 4" keeps its number only while it fits)
  let prev = '';
  while (prev !== s && s.length > max) {
    prev = s;
    s = s.replace(VERSION, '').trim();
  }
  if (s.length <= max) return s;
  const words = s.split(/\s+/).filter(Boolean);
  let short = words.map(squeeze).join(' ');
  if (short.length <= max) return short;
  short = words.map(squeeze).join('');
  if (short.length <= max) return short;
  if (words.length > 2) {
    // "Chandler Limited Curve Bender" -> "Chndlr LCB"
    const head = squeeze(words[0]);
    const initials = words.slice(1).map((w) => w[0].toUpperCase()).join('');
    const both = `${head}${initials}`;
    if (both.length <= max) return both;
    return head.slice(0, Math.max(3, max - initials.length)) + initials.slice(0, max - 3);
  }
  return short.slice(0, max);
}
