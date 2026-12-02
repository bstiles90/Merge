// Setup › Line check: set every channel's gain to the level its plugins were built for, during the
// line check, with no operator. Sources are checked one at a time; each channel sets itself.

import { visibleChannels } from '../core/channels';
import { CLIP_DB, LOW_PREAMP_GAIN_DB, NEEDED_WINDOWS } from '../core/lineCheck';
import { useConsole } from '../core/store';
import { checkable, lineCheckStatus, recheckChannel, saveLearnedTargets, setLineCheck, startLearning, stopLearning, useLineCheck } from '../native/lineCheckRun';
import { useNative } from '../native/bridge';
import { UnusedToggle } from './UnusedToggle';
import { useState } from 'react';

const fmt = (db: number | undefined) => (db === undefined || !isFinite(db) ? '—' : `${db > 0 ? '+' : ''}${db.toFixed(1)}`);

export function LineCheckPanel() {
  const s = useConsole();
  const lcs = useLineCheck();
  const connected = useNative((n) => n.status === 'connected');
  const [saved, setSaved] = useState<number | null>(null);
  // inputs only: never buses, test sources or channels with nothing patched
  const chans = visibleChannels(s).filter(checkable);
  const withTarget = s.channels.filter((c) => checkable(c) && c.lineCheckTargetDb !== undefined).length;
  return (
    <div className="panel line-check">
      <div className="panel-title row between">
        <span>Line check</span>
        <UnusedToggle />
      </div>
      <p className="hint">
        Sets each channel's gain so its source reaches its plugins at the level they were built for, whatever the preamps were set to this week.
        <b>Full band</b>: every channel listens at once while the band plays and people sing; each sets its gain after about 20 seconds of playing (toms and overheads, mostly bleed, are worth a check on their own).
        <b>One at a time</b>: check sources one by one; each channel sets itself after about 8 seconds. Scenes never recall gain, so it stays as set.
        With no one at the computer, start it remotely: OSC <code>/merge/linecheck 1</code> (or <code>/merge/cue</code> to a scene with “Starts line check”), or a user key set to <i>Line check</i> (Stream Deck, MIDI, control surface).
        It stops by itself when another scene is recalled, or after 10 minutes with no channel checked, so it never runs into the service.
      </p>
      <div className="row wrap lc-actions">
        <span className="seg lc-style" title="How line check listens (a key or OSC start uses this too)">
          <button className={(s.lineCheckStyle ?? 'band') === 'band' ? 'on' : ''} disabled={lcs.mode === 'check'} onClick={() => s.update(() => ({ lineCheckStyle: 'band' }))}>Full band</button>
          <button className={s.lineCheckStyle === 'single' ? 'on' : ''} disabled={lcs.mode === 'check'} onClick={() => s.update(() => ({ lineCheckStyle: 'single' }))}>One at a time</button>
        </span>
        {lcs.mode === null && (
          <>
            <button className="primary" disabled={!connected || !withTarget} onClick={() => { setSaved(null); setLineCheck(true); }} title={withTarget ? 'Start listening: check sources one at a time' : 'Learn targets first'}>
              Start line check
            </button>
            <button disabled={!connected} onClick={() => { setSaved(null); startLearning(); }} title="Learn each channel's target from a check or service that was gained right (play the recording or check live)">
              Learn targets…
            </button>
            {saved !== null && <span className="hint">{saved} target{saved === 1 ? '' : 's'} saved</span>}
          </>
        )}
        {lcs.mode === 'check' && (
          <>
            <span className="lc-live">● Checking: {(s.lineCheckStyle ?? 'band') === 'band' ? 'the band plays and people sing; every channel listens at once' : 'play each source on its own'}</span>
            <button onClick={() => setLineCheck(false)}>Stop</button>
          </>
        )}
        {lcs.mode === 'learn' && (
          <>
            <span className="lc-live">● Learning: play the approved recording or check (gains as they should be)</span>
            <button className="primary" onClick={() => { setSaved(saveLearnedTargets()); stopLearning(); }}>Save targets</button>
            <button onClick={stopLearning}>Cancel</button>
          </>
        )}
      </div>
      <table className="list lc-table">
        <thead>
          <tr><th>Ch</th><th>Source</th><th title="Where its loud parts should peak (dBFS after gain, as the meters read)">Target peak</th><th>Gain</th><th>Status</th><th /></tr>
        </thead>
        <tbody>
          {chans.map((c) => {
            const st = lcs.mode ? lineCheckStatus(c) : undefined;
            return (
              <tr key={c.id}>
                <td className="lc-name"><span className="dot" style={{ background: c.color }} /> {c.id.slice(2)} {c.name}</td>
                <td className="num lc-src">{c.inputMode === 'playback' ? 'Playback' : `IN ${(c.source.deviceChannel ?? 0) + 1}${c.stereo ? `/${(c.source.deviceChannelR ?? (c.source.deviceChannel ?? 0) + 1) + 1}` : ''}`}</td>
                <td>
                  <input className="lc-target" type="number" step={0.5} value={c.lineCheckTargetDb ?? ''} placeholder="—" title="Where its loud parts should peak going into its plugins (dBFS after gain, as the meters read)"
                    onChange={(e) => s.updateChannel(c.id, { lineCheckTargetDb: e.target.value === '' ? undefined : Number(e.target.value) })} />
                </td>
                <td className="num">{fmt(c.gainDb)}</td>
                <td className="lc-status"><StatusText st={st} mode={lcs.mode} target={c.lineCheckTargetDb} /></td>
                <td>{lcs.mode === 'check' && st?.status === 'done' && <button className="lc-again" onClick={() => recheckChannel(c.id)}>Check again</button>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function StatusText({ st, mode, target }: { st: ReturnType<typeof lineCheckStatus>; mode: 'check' | 'learn' | null; target?: number }) {
  if (!mode || !st) return <span className="hint">{target === undefined ? 'No target yet' : 'Ready'}</span>;
  if (mode === 'learn') {
    if (st.status === 'done') return <span>Learned: peaks at {fmt(st.learnedDb)} dBFS</span>;
    return <Progress n={st.windows} label={st.windows ? 'Listening' : 'Not heard yet'} />;
  }
  if (st.status === 'noTarget') return <span className="hint">No target (learn one)</span>;
  if (st.status === 'waiting') return <span className="hint">Waiting for it</span>;
  if (st.status === 'listening') return <Progress n={st.windows} needed={st.needed} label="Listening" />;
  return (
    <span className={st.hot || st.quiet || st.limited ? 'lc-warn' : 'lc-ok'}>
      ✓ Gain set to {fmt(st.gainDb)} dB
      {st.limited && ` · stopped short of the target so its loudest peak stays under -1 dBFS`}
      {st.hot && ` · clipping at the preamp (peaks over ${CLIP_DB} dBFS): turn it down there and check again`}
      {st.quiet && ` · the preamp is low (over +${LOW_PREAMP_GAIN_DB} dB of gain brings its noise up): turn it up and check again`}
    </span>
  );
}

const Progress = ({ n, label, needed = NEEDED_WINDOWS }: { n: number; label: string; needed?: number }) => (
  <span className="lc-progress" title={`${Math.round((n * 0.4) * 10) / 10} s of ${needed * 0.4} s heard`}>
    <span className="lc-bar"><span style={{ width: `${Math.min(100, (100 * n) / needed)}%` }} /></span>
    {label}
  </span>
);
