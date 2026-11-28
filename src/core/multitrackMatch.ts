// Multitrack import: which file goes on which channel.
//
// Recorders name files their own way ("Vox2-1.wav", "05_LdVox.wav", "Gtr Ac L.wav"), so the
// match is scored, not exact: file and channel names are split into words, common abbreviations
// are mapped to one word (Vox = Vocal, Gtr = Guitar, BV = BGV...), and numbers must agree (T1 is
// never T2). A pairing the engineer confirmed is remembered in the show, so the next recording
// from the same recorder maps itself. Nothing is placed without the engineer seeing the list:
// a file with no good match stays unassigned instead of landing on whatever channel is free.

import { newId } from './defaults';
import { trackKey, type AudioFileInfo } from './multitrack';
import type { Channel, Clip } from './types';

const SYNONYMS: Record<string, string> = {
  vox: 'vocal', vocal: 'vocal', vocals: 'vocal', vx: 'vocal', voc: 'vocal', vo: 'vocal', voice: 'vocal',
  ld: 'lead', lead: 'lead', lv: 'lead',
  bgv: 'bgv', bgvs: 'bgv', bv: 'bgv', bvs: 'bgv', backing: 'bgv', bvox: 'bgv', harmony: 'bgv', harm: 'bgv',
  gtr: 'guitar', gtrs: 'guitar', guitar: 'guitar', guitars: 'guitar', gt: 'guitar',
  ac: 'acoustic', aco: 'acoustic', acous: 'acoustic', acoustic: 'acoustic', agtr: 'acoustic',
  el: 'electric', elec: 'electric', electric: 'electric', egtr: 'electric',
  kik: 'kick', kick: 'kick', kd: 'kick', bd: 'kick',
  snr: 'snare', sn: 'snare', snare: 'snare', sd: 'snare',
  top: 'top', bot: 'bottom', btm: 'bottom', bottom: 'bottom',
  oh: 'overhead', ohs: 'overhead', overhead: 'overhead', overheads: 'overhead',
  hh: 'hat', hat: 'hat', hats: 'hat', hihat: 'hat',
  tom: 'tom', toms: 'tom', tm: 'tom', fl: 'floor', floor: 'floor',
  key: 'keys', keys: 'keys', kb: 'keys', kbd: 'keys', kybd: 'keys', piano: 'piano', pno: 'piano', pn: 'piano',
  syn: 'synth', synth: 'synth', synths: 'synth', pad: 'pad', pads: 'pad',
  bs: 'bass', bass: 'bass', bas: 'bass', bgtr: 'bass',
  rm: 'room', room: 'room', rooms: 'room', amb: 'audience', ambient: 'audience', aud: 'audience', audience: 'audience', crowd: 'audience',
  l: 'l', left: 'l', lt: 'l', r: 'r', right: 'r', rt: 'r',
  trk: 'track', track: 'track', tracks: 'track', trax: 'track', playback: 'track', pb: 'track',
  clk: 'click', click: 'click', perc: 'perc', percussion: 'perc', shkr: 'shaker', shaker: 'shaker',
  tamb: 'tambourine', tambo: 'tambourine', tambourine: 'tambourine', di: 'di', dir: 'di',
  in: 'in', out: 'out', trig: 'trigger', trigger: 'trigger', sub: 'sub',
};
const FILLER = new Set(['mic', 'ch', 'channel', 'the', 'and', 'take', 'tk', 'mono', 'stereo', 'wav', 'aif', 'aiff']);

interface Parsed { words: Set<string>; nums: string[] }

/** "Vox2-1" → words {vocal}, numbers [2, 1]; "T1 Trigger" → {tom, trigger}, [1]. */
export function parseName(name: string): Parsed {
  const base = trackKey(name).replace(/[-_.,()[\]]+/g, ' ');
  const words = new Set<string>();
  const nums: string[] = [];
  for (const raw of base.split(/\s+/).filter(Boolean)) {
    // split letter / digit runs: "vox2" → vox 2, "t1" → t 1, "oh1" → oh 1
    for (const part of raw.match(/[a-z]+|\d+/g) ?? []) {
      if (/^\d+$/.test(part)) nums.push(String(Number(part)));
      else if (part === 't' && /t\d/.test(raw)) words.add('tom');
      else if (!FILLER.has(part)) words.add(SYNONYMS[part] ?? part);
    }
  }
  return { words, nums };
}

/** 0..1: how well a file name fits a channel name. */
export function nameScore(fileName: string, channelName: string): number {
  if (!channelName.trim()) return 0;
  if (trackKey(fileName) === trackKey(channelName)) return 1;
  const f = parseName(fileName), c = parseName(channelName);
  if (!f.words.size || !c.words.size) return 0;
  let common = 0;
  for (const w of c.words) if (f.words.has(w)) common++;
  if (!common) return 0;
  let s = (2 * common) / (f.words.size + c.words.size);
  // a side (L / R) that disagrees is a different channel
  if ((f.words.has('l') && c.words.has('r')) || (f.words.has('r') && c.words.has('l'))) return 0;
  if (c.nums.length) {
    // the channel's number(s) must appear in the file name: T1 is never T2
    if (c.nums.every((n) => f.nums.includes(n))) s = Math.min(1, s + 0.05);
    else return f.nums.length ? s * 0.25 : s * 0.6;
  }
  else if (f.nums.length) s *= 0.9; // "Electric 2 L" fits "Electric L" less well than "Electric L" does
  return Math.round(s * 100) / 100;
}

export type MatchReason = 'remembered' | 'name' | 'none';

export interface Proposal {
  file: AudioFileInfo;
  channelId: string | null;
  score: number;
  reason: MatchReason;
}

/** The key a file is remembered by: its name without numbering in front ("05_LdVox" → "ldvox"). */
export const fileKey = (name: string) => trackKey(name);

/** Below this a name match is not proposed: the file stays unassigned for the engineer to place. */
export const MIN_SCORE = 0.5;

/**
 * Propose a channel for every file, one file per channel: remembered pairings first, then the
 * best-scoring name matches. Channels that already have clips are only used for remembered names.
 */
export function proposeMultitrack(channels: Pick<Channel, 'id' | 'name'>[], files: AudioFileInfo[], remembered: Record<string, string> = {}): Proposal[] {
  const out = new Map<AudioFileInfo, Proposal>(files.map((f) => [f, { file: f, channelId: null, score: 0, reason: 'none' as MatchReason }]));
  const taken = new Set<string>();
  const byName = new Map(channels.map((c) => [c.name, c.id]));
  for (const f of files) {
    const want = remembered[fileKey(f.name)];
    const id = want !== undefined ? byName.get(want) : undefined;
    if (id && !taken.has(id)) {
      taken.add(id);
      out.set(f, { file: f, channelId: id, score: 1, reason: 'remembered' });
    }
  }
  const pairs: { f: AudioFileInfo; id: string; s: number }[] = [];
  for (const f of files) {
    if (out.get(f)!.channelId) continue;
    for (const c of channels) {
      const s = nameScore(f.name, c.name);
      if (s >= MIN_SCORE) pairs.push({ f, id: c.id, s });
    }
  }
  pairs.sort((a, b) => b.s - a.s);
  for (const p of pairs) {
    if (taken.has(p.id) || out.get(p.f)!.channelId) continue;
    taken.add(p.id);
    out.set(p.f, { file: p.f, channelId: p.id, score: p.s, reason: 'name' });
  }
  return files.map((f) => out.get(f)!);
}

/** Clips for the confirmed assignments, all starting together so the tracks stay in sync. */
export function clipsForAssignments(assign: { file: AudioFileInfo; channelId: string | null }[], start = 0): Clip[] {
  return assign
    .filter((a) => a.channelId)
    .map((a) => ({ id: newId('clip'), trackId: a.channelId!, name: a.file.name, start, offset: 0, duration: a.file.duration, bufferId: a.file.file, channels: a.file.channels, file: a.file.file }));
}

/** The pairings to remember after an import: file key → channel name. */
export function rememberAssignments(prev: Record<string, string> | undefined, assign: { file: AudioFileInfo; channelId: string | null }[], channels: Pick<Channel, 'id' | 'name'>[]): Record<string, string> {
  const next = { ...(prev ?? {}) };
  for (const a of assign) {
    const ch = channels.find((c) => c.id === a.channelId);
    if (ch?.name) next[fileKey(a.file.name)] = ch.name;
  }
  return next;
}
