import { describe, expect, it } from 'vitest';
import { defaultState } from '../core/defaults';
import { remoteMeterFrame, remoteSnapshot, startRemoteFeed } from './remoteFeed';
import { boothReduce, initialModel, isStale, meterFill } from '../remote/booth';
import { oscCalls } from '../control/osc';
import type { ConsoleState } from '../core/types';

function show(): ConsoleState {
  const s = structuredClone(defaultState());
  s.showName = 'FFC';
  s.channels[0] = { ...s.channels[0], name: 'Kick In', faderDb: -9.2, source: { kind: 'input', deviceChannel: 0 } as never };
  s.channels[2] = { ...s.channels[2], name: 'Lead Vocal', faderDb: 0, mute: true, source: { kind: 'input', deviceChannel: 34 } as never };
  return s;
}

describe('booth remote feed', () => {
  it('sends the strips in use with their OSC addresses', () => {
    const r = remoteSnapshot(show());
    const kick = r.channels.find((c) => c.name === 'Kick In')!;
    expect(kick.osc).toBe('/merge/ch/1');
    expect(kick.db).toBe(-9.2);
    expect(r.channels.find((c) => c.name === 'Lead Vocal')!.muted).toBe(true);
    expect(r.main.osc).toBe('/merge/main');
    expect(r.showName).toBe('FFC');
  });

  it('a booth fader move, as OSC, moves the console fader', () => {
    const s = show();
    const kick = remoteSnapshot(s).channels.find((c) => c.name === 'Kick In')!;
    const r = oscCalls(s, `${kick.osc}/fader`, [-3.5]);
    expect(r.calls).toEqual([{ type: 'channel.fader.set', args: { id: 'ch1', db: -3.5 } }]);
    const main = oscCalls(s, '/merge/main/fader', [-200]);
    expect(main.calls[0].args).toEqual({ db: -90 });
  });

  it('meters in dBFS for the strips shown, with loudness', () => {
    const st = remoteSnapshot(show());
    const f = remoteMeterFrame(st, new Map([['ch1', { peak: 0.5, peakR: 0.25 }], ['ch9', { peak: 1 }], ['main', { peak: 0.1 }]]), {
      momentary: -14.04, shortTerm: -15, integrated: -Infinity, peak: [0, 0],
    });
    expect(f.m.ch1).toEqual([-6, -12]);
    expect(f.m.ch9).toBeUndefined(); // not shown
    expect(f.m.main).toEqual([-20, -20]);
    expect(f.loud).toEqual([-14, -15, null]);
  });

  it('sends nothing while no booth page is open, then state once and meters each tick', async () => {
    const sent: { type: string }[] = [];
    let viewers = 0;
    const stop = startRemoteFeed({
      viewers: () => viewers, state: show, device: () => undefined, meters: () => new Map(), loudness: () => null, perf: () => undefined,
      send: (m) => sent.push(m as { type: string }),
    });
    await new Promise((r) => setTimeout(r, 250));
    expect(sent).toHaveLength(0);
    viewers = 1;
    await new Promise((r) => setTimeout(r, 450));
    stop();
    expect(sent.filter((m) => m.type === 'remote.state')).toHaveLength(1); // unchanged state isn't resent
    expect(sent.filter((m) => m.type === 'remote.meters').length).toBeGreaterThanOrEqual(3);
  });
});

describe('booth page model', () => {
  it('follows hello, auth and state messages', () => {
    let m = boothReduce({ ...initialModel, connected: true }, { type: 'remote.hello', control: true }, 0);
    expect(m.controlOffered).toBe(true);
    m = boothReduce(m, { type: 'remote.auth', ok: false, error: 'Wrong PIN.' }, 0);
    expect(m.inControl).toBe(false);
    expect(m.authError).toBe('Wrong PIN.');
    m = boothReduce(m, { type: 'remote.auth', ok: true }, 0);
    expect(m.inControl).toBe(true);
    m = boothReduce(m, { type: 'remote.auth', ok: false, revoked: true }, 0);
    expect(m.inControl).toBe(false);
    expect(m.authError).toMatch(/PIN was changed/);
    m = boothReduce(m, { type: 'remote.hello', control: false }, 0);
    expect(m.controlOffered).toBe(false);
  });

  it('says when Merge stops sending', () => {
    let m = boothReduce({ ...initialModel, connected: true }, { type: 'remote.state', state: remoteSnapshot(show()) }, 0);
    m = boothReduce(m, { type: 'remote.meters', m: {}, loud: [null, null, null] }, 1000);
    expect(isStale(m, 2500)).toBe(false);
    expect(isStale(m, 3500)).toBe(true);
    expect(meterFill(0)).toBe(1);
    expect(meterFill(-60)).toBe(0);
  });
});
