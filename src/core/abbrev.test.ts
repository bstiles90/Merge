import { describe, expect, it } from 'vitest';
import { abbreviatePlugin as a } from './abbrev';

describe('plugin name abbreviations', () => {
  it('keeps names that fit', () => {
    for (const n of ['Pro-Q 4', 'Silencer', 'CLA-76', 'RBass', 'L2', 'Gullfoss', 'soothe2', 'PSE']) expect(a(n)).toBe(n);
  });
  it('drops format tags and versions first', () => {
    expect(a('CLA-76 (m)')).toBe('CLA-76');
    expect(a('Trackspacer 2.5')).toBe('Trkspcr');
    expect(a('Renaissance Axx (m)').length).toBeLessThanOrEqual(9);
    expect(a('Purafied 5420')).toBe('Prfd 5420'); // a model number stays
  });
  it('squeezes long words, one line, no ellipsis', () => {
    expect(a('Smack Attack')).toBe('Smk Atk');
    expect(a('Waves Tune Real-Time')).toMatch(/^Wvs/);
    expect(a('Chandler Limited Curve Bender')).toBe('ChndlrLCB');
    for (const n of ['Valhalla VintageVerb', 'VM VCC MixBuss', 'Decapitator', 'Tonal Balance Control 2', 'bx_shredspread', 'FabFilter Pro-MB'])
      expect(a(n).length).toBeLessThanOrEqual(9);
  });
});
