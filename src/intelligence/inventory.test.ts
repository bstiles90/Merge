import { describe, expect, it } from 'vitest';
import { defaultState } from '../core/defaults';
import type { NativeInsert } from '../native/bridge';
import { buildInventory, hintFor, proposeRole } from './inventory';

// the first real strip (lead vocal), in rack order
const RACK = ['Clarity Vx Pro (m)', 'Pro-Q 4', 'Waves Tune Real-Time (m)', 'CLA-76 (m)', 'CLA-2A (m)', 'Pro-C 3'];

function vocalShow() {
  const s = defaultState();
  const ch = { ...s.channels[0], name: 'Vox1', gainDb: 2.2, inserts: RACK.map((n, i) => ({ id: `ins${i}`, pluginId: `audiounit:AudioUnit-${n}-0-0`, pluginName: n, bypass: false, params: {}, state: 'b64:secret' })) };
  return { ...s, showName: 'Vocal Strip Test', channels: [ch, ...s.channels.slice(1)] };
}

const p = (name: string, text = '0', label = '') => ({ id: name, name, value: 0.5, text, label, steps: 0 });
const native: Record<string, NativeInsert> = {
  ins3: { name: 'CLA-76 (m)', vendor: 'Waves', version: '17.1.42', format: 'AudioUnit', latency: 0, params: [p('Input', '-20.7', 'dB'), p('Output', '-19.2', 'dB'), p('Attack'), p('Ratio')] },
  ins5: { name: 'Pro-C 3', vendor: 'FabFilter', params: [p('Threshold', '-14.6', 'dB'), p('Ratio'), p('Lookahead'), p('Output Level')] },
};

describe('plugin roles (proposals)', () => {
  it('recognises the vocal chain', () => {
    expect(RACK.map((n) => proposeRole(n).role)).toEqual(['cleanup', 'eq', 'pitch', 'compressor', 'compressor', 'compressor']);
    expect(proposeRole('CLA-76 (m)').kind).toBe('drive');
    expect(proposeRole('CLA-2A (m)').kind).toBe('peak-reduction');
    expect(proposeRole('Pro-C 3').kind).toBe('threshold');
    expect(proposeRole('Clarity Vx Pro (m)').neverTouch).toBe(true);
    expect(proposeRole('Waves Tune Real-Time (m)').neverTouch).toBe(true);
    expect(proposeRole('Some Unknown Thing').neverTouch).toBe(true);
  });
  it('hints the right controls per kind and never topology', () => {
    expect(hintFor('compressor', 'threshold', 'Threshold')).toBe('candidate');
    expect(hintFor('compressor', 'drive', 'Input')).toBe('candidate');
    expect(hintFor('compressor', 'drive', 'Threshold')).toBe('context');
    expect(hintFor('compressor', 'peak-reduction', 'Peak Reduction')).toBe('candidate');
    expect(hintFor('compressor', 'threshold', 'Lookahead')).toBe('never');
    expect(hintFor('eq', undefined, 'Band 3 Gain')).toBe('candidate');
    expect(hintFor('eq', undefined, 'Band 3 Frequency')).toBe('context');
    expect(hintFor('eq', undefined, 'Oversampling')).toBe('never');
  });
  it('real Waves / FabFilter parameter lists (first plugin list from the Intelligence Beta)', () => {
    // CLA-76: Input / Output are the knobs; Input_1..17 are internal copies; Auto Makeup is a switch
    expect(hintFor('compressor', 'drive', 'Input')).toBe('candidate');
    expect(hintFor('compressor', 'drive', 'Output')).toBe('candidate');
    expect(hintFor('compressor', 'drive', 'Input_7')).toBe('never');
    expect(hintFor('compressor', 'drive', 'Auto Makeup', 2)).toBe('context');
    expect(hintFor('compressor', 'drive', 'Reduction Meter')).toBe('meter');
    // CLA-2A
    expect(hintFor('compressor', 'peak-reduction', 'Peak Reduction')).toBe('candidate');
    expect(hintFor('compressor', 'peak-reduction', 'Gain')).toBe('candidate');
    expect(hintFor('compressor', 'peak-reduction', 'Peak Reduction_4')).toBe('never');
    expect(hintFor('compressor', 'peak-reduction', 'GR-Meter')).toBe('meter');
    expect(hintFor('compressor', 'peak-reduction', 'VU Display', 3)).toBe('context');
    // Pro-C 3
    expect(hintFor('compressor', 'threshold', 'Threshold')).toBe('candidate');
    expect(hintFor('compressor', 'threshold', 'Auto Threshold', 2)).toBe('context');
    expect(hintFor('compressor', 'threshold', 'Lock Auto Threshold', 2)).toBe('context');
    expect(hintFor('compressor', 'threshold', 'Output Level')).toBe('candidate');
    expect(hintFor('compressor', 'threshold', 'Output Pan')).toBe('context');
    expect(hintFor('compressor', 'threshold', 'Meter Scale', 5)).toBe('context');
  });
});

describe('buildInventory', () => {
  const inv = buildInventory(vocalShow(), native, 'Intelligence Beta test', new Date('2026-11-28T00:00:00Z'));
  it('lists only strips with plugins, in rack order, nothing permitted', () => {
    expect(inv.strips.map((s) => s.name)).toEqual(['Vox1']);
    const v = inv.strips[0];
    expect(v.inputGainDb).toBe(2.2);
    expect(v.inserts.map((i) => i.plugin)).toEqual(RACK);
    expect(v.inserts.every((i) => i.permitted === false)).toBe(true);
    expect(v.inserts[0].format).toBe('AudioUnit');
  });
  it('the three compressors form one staged chain, in order', () => {
    expect(inv.strips[0].compressionChain).toEqual(['ins3', 'ins4', 'ins5']);
  });
  it('carries the plugin’s own parameter names, values and units, with hints', () => {
    const cla76 = inv.strips[0].inserts[3];
    expect(cla76).toMatchObject({ vendor: 'Waves', version: '17.1.42', loaded: true });
    expect(cla76.params.map((x) => [x.name, x.text, x.label, x.hint])).toEqual([
      ['Input', '-20.7', 'dB', 'candidate'], ['Output', '-19.2', 'dB', 'candidate'], ['Attack', '0', '', 'context'], ['Ratio', '0', '', 'context'],
    ]);
    expect(inv.strips[0].inserts[5].params.find((x) => x.name === 'Lookahead')?.hint).toBe('never');
  });
  it('marks plugins that are not loaded, and holds no plugin state or file paths', () => {
    expect(inv.strips[0].inserts[1].loaded).toBe(false);
    const text = JSON.stringify(inv);
    expect(text).not.toContain('b64:secret');
    expect(text).not.toMatch(/\/Users\//);
  });
});
