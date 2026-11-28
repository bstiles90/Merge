// Merge Intelligence Beta: the plugin list (staircase F2).
//
// For every strip with plugins: the plugins in rack order, what each one is (vendor, version,
// format) and every parameter the plugin reports (name, displayed value, units, steps). Built
// from what the engine says about the loaded plugins, so names and values are the plugin's own.
//
// The roles and parameter hints are PROPOSALS for the engineer to confirm. Nothing here allows
// Intelligence to change anything: every plugin starts as not permitted.

import type { ConsoleState, InsertSlot } from '../core/types';
import type { NativeInsert } from '../native/bridge';

export const INVENTORY_SCHEMA = 'merge.intelligence.inventory/1';

export type Role = 'eq' | 'compressor' | 'deesser' | 'pitch' | 'cleanup' | 'unknown';

export interface Proposal {
  role: Role;
  /** compressors: how "more compression" is reached on this plugin */
  kind?: 'threshold' | 'drive' | 'peak-reduction';
  /** plain-language meaning, for the engineer to confirm */
  meaning: string;
  /** Intelligence may never touch this plugin (pitch correction, noise / ambience removal) */
  neverTouch: boolean;
}

interface Known { match: RegExp; proposal: Proposal }

// Products seen on real strips, plus the obvious families. Order matters: first match wins.
const KNOWN: Known[] = [
  { match: /pro-?q/i, proposal: { role: 'eq', meaning: 'EQ: band gain may move; frequencies, Q and band types stay as set', neverTouch: false } },
  { match: /pro-?c/i, proposal: { role: 'compressor', kind: 'threshold', meaning: 'more compression = threshold down', neverTouch: false } },
  { match: /cla-?76|1176/i, proposal: { role: 'compressor', kind: 'drive', meaning: 'more compression = input up, output down to compensate', neverTouch: false } },
  { match: /cla-?2a|la-?2a/i, proposal: { role: 'compressor', kind: 'peak-reduction', meaning: 'more compression = peak reduction up, gain compensates', neverTouch: false } },
  { match: /de-?ess|sibilan/i, proposal: { role: 'deesser', meaning: 'more de-essing = threshold down / range up', neverTouch: false } },
  { match: /tune|melodyne|pitch/i, proposal: { role: 'pitch', meaning: 'pitch correction: never touched', neverTouch: true } },
  { match: /clarity|clear|denois|de-?noise|ambience|dialogue isolate/i, proposal: { role: 'cleanup', meaning: 'noise / ambience removal: never touched', neverTouch: true } },
  { match: /\beq\b|equali/i, proposal: { role: 'eq', meaning: 'EQ: band gain may move', neverTouch: false } },
  { match: /comp|limit|leveler|leveller/i, proposal: { role: 'compressor', meaning: 'compressor: mapping to be measured', neverTouch: false } },
];

export function proposeRole(pluginName: string): Proposal {
  return KNOWN.find((k) => k.match.test(pluginName))?.proposal ?? { role: 'unknown', meaning: 'not recognised: left alone', neverTouch: true };
}

export type Hint = 'candidate' | 'never' | 'context' | 'meter';

// Controls that change latency, topology or character: never moved, whatever the plugin.
const NEVER = /look-?ahead|oversampl|bypass|\bmode\b|side-?chain|\bsc\b|character|style|quality|latency|\bmidi\b|preset|routing|channel mode|\bm\/s\b|mid.?side|solo|\bmute\b/i;

// Read-only outputs some plugins expose (gain reduction, VU): useful for measuring, never set.
const METER = /meter|\bvu\b|vu (display|in|out)|peak ?led|reduction meter|gr-?meter/i;

/** Parameter hint for a plugin role: candidate (may be proposed for permission), never, meter
    (read-only output, useful for measuring) or context (read only). `steps` > 0 = a switch or menu. */
export function hintFor(role: Role, kind: Proposal['kind'], paramName: string, steps = 0): Hint {
  if (METER.test(paramName) && !/display|scale|show/i.test(paramName)) return 'meter';
  if (NEVER.test(paramName)) return 'never';
  // Waves exposes internal copies of its knobs ("Input_1", "Peak Reduction_3"): never set those
  if (/_\d+$/.test(paramName)) return 'never';
  const n = paramName.toLowerCase();
  // switches and modes (auto gain, auto threshold, lock...) and panning are never moved by Intelligence
  if (steps > 0 || /\bauto\b|\block\b|\bpan\b/.test(n)) return 'context';
  if (role === 'compressor') {
    if (kind === 'threshold' && /thresh/.test(n)) return 'candidate';
    if (kind === 'drive' && /^input|in gain|input gain/.test(n)) return 'candidate';
    if (kind === 'peak-reduction' && /peak ?red/.test(n)) return 'candidate';
    if (/output|make-?up|^gain$/.test(n)) return 'candidate'; // level compensation
    return 'context';
  }
  if (role === 'eq') return /gain/.test(n) && !/output|auto/.test(n) ? 'candidate' : 'context';
  if (role === 'deesser') return /thresh|range|amount|reduction/.test(n) ? 'candidate' : 'context';
  return role === 'pitch' || role === 'cleanup' || role === 'unknown' ? 'never' : 'context';
}

export interface InventoryParam {
  index: number;
  id: string;
  name: string;
  text: string;
  label: string;
  /** normalised 0..1, as the plugin reports it */
  value: number;
  steps: number;
  hint: Hint;
}

export interface InventoryInsert {
  slotId: string;
  order: number;
  plugin: string;
  pluginId: string;
  vendor?: string;
  version?: string;
  format?: string;
  /** no Apple Silicon code: runs in a macOS helper process (Rosetta) */
  intelOnly?: boolean;
  bypass: boolean;
  /** loaded in the engine right now (parameters are only known for loaded plugins) */
  loaded: boolean;
  error?: string;
  latency?: number;
  proposed: Proposal;
  /** permission is the engineer's decision, never proposed as granted */
  permitted: false;
  params: InventoryParam[];
}

export interface InventoryStrip {
  strip: string;
  name: string;
  inputGainDb?: number;
  inserts: InventoryInsert[];
  /** compressors in rack order: a staged chain, adjusted as a whole (plugin architecture §14) */
  compressionChain: string[];
}

export interface Inventory {
  schema: string;
  app: string;
  created: string;
  show: string;
  strips: InventoryStrip[];
}

function insertsOf(list: InsertSlot[], native: Record<string, NativeInsert>): InventoryInsert[] {
  return list.map((ins, order) => {
    const n = native[ins.id];
    const name = n?.name || ins.pluginName || ins.pluginId;
    const proposed = proposeRole(name);
    return {
      slotId: ins.id,
      order: order + 1,
      plugin: name,
      pluginId: ins.pluginId,
      vendor: n?.vendor || undefined,
      version: n?.version || undefined,
      format: n?.format || formatFromId(ins.pluginId),
      intelOnly: n?.intelOnly || undefined,
      bypass: ins.bypass,
      loaded: !!n && !n.loading && !n.error,
      error: n?.error,
      latency: n?.latency,
      proposed,
      permitted: false,
      params: (n?.params ?? []).map((p, index) => ({
        index,
        id: p.id,
        name: p.name,
        text: p.text,
        label: p.label,
        value: p.value,
        steps: p.steps,
        hint: proposed.neverTouch ? 'never' : hintFor(proposed.role, proposed.kind, p.name, p.steps),
      })),
    };
  });
}

const formatFromId = (id: string) => (id.startsWith('vst3:') ? 'VST3' : id.startsWith('audiounit:') || id.startsWith('aucode:') ? 'AudioUnit' : undefined);

/** The plugin list for every strip that has plugins (channels, buses, Main LR). No file paths. */
export function buildInventory(s: Pick<ConsoleState, 'showName' | 'channels' | 'buses' | 'main'>, native: Record<string, NativeInsert>, app: string, now = new Date()): Inventory {
  const strips: InventoryStrip[] = [];
  const add = (strip: string, name: string, list: InsertSlot[], inputGainDb?: number) => {
    if (!list.length) return;
    const inserts = insertsOf(list, native);
    strips.push({ strip, name, inputGainDb, inserts, compressionChain: inserts.filter((i) => i.proposed.role === 'compressor' && !i.bypass).map((i) => i.slotId) });
  };
  s.channels.forEach((c) => add(c.id, c.name, c.inserts, c.gainDb));
  s.buses.forEach((b) => add(b.id, b.name, b.inserts));
  add('main', 'Main LR', s.main.inserts);
  return { schema: INVENTORY_SCHEMA, app, created: now.toISOString(), show: s.showName, strips };
}
