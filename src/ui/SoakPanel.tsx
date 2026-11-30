import { useEffect, useMemo, useState } from 'react';
import { useConsole } from '../core/store';
import { fmtDuration, soakReportHtml } from '../core/soakReport';
import { sendNative, useNative } from '../native/bridge';
import { ConfirmButton } from './controls';

const clock = (sec = 0) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/** Top-bar chip while a soak test is recording. */
export function SoakChip({ onOpen }: { onOpen: () => void }) {
  const soak = useNative((n) => n.soak);
  if (!soak?.active) return null;
  return (
    <button className="soak-chip" onClick={onOpen} title={`Soak test "${soak.name ?? ''}" recording: ${soak.events ?? 0} events logged. Click for the live view and report.`}>
      <i className="soak-dot" />SOAK {clock(soak.elapsed)}
    </button>
  );
}

/** Soak test: start / stop recording, live numbers, notes, and the report (view + export). */
export function SoakDialog({ onClose }: { onClose: () => void }) {
  const soak = useNative((n) => n.soak);
  const perf = useNative((n) => n.perf);
  const report = useNative((n) => n.soakReport);
  const showName = useConsole((s) => s.showName);
  const [name, setName] = useState(`${showName || 'Show'} soak`);
  const [note, setNote] = useState('');
  const [viewing, setViewing] = useState(false);
  useEffect(() => sendNative({ type: 'soak.status' }), []);
  const html = useMemo(() => (report ? soakReportHtml(report, __MERGE_VERSION__) : ''), [report]);
  const active = !!soak?.active;
  const askReport = () => {
    useNative.setState({ soakReport: undefined });
    setViewing(true);
    sendNative({ type: 'soak.report' });
  };
  const exportName = report ? `${report.name || 'Merge soak'} ${new Date(report.started || Date.now()).toISOString().slice(0, 10)} ${report.pass ? 'PASS' : 'FAIL'}` : '';

  return (
    <div className="lock-screen" role="dialog" aria-label="Soak test" onClick={onClose}>
      <div className={'lock-box soak-box' + (viewing ? ' wide' : '')} onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          <div className="lock-title">Soak test</div>
          <button onClick={onClose}>Close</button>
        </div>
        {!viewing && (
          <>
            <p className="hint">
              Records once a second while Merge runs: DSP load, late blocks, dropouts, memory, the critical path, plugin stalls and failures, device
              interruptions and recording errors, with every warning and error timestamped. It keeps going if Merge quits or crashes and is opened again.
              Monitoring adds no work to the audio thread beyond one counter per block.
            </p>
            {!active ? (
              <div className="row">
                <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Test name" style={{ flex: 1 }} />
                <button className="go" onClick={() => sendNative({ type: 'soak.start', name })}>Start recording</button>
              </div>
            ) : (
              <>
                <div className="soak-live">
                  <div><b>{clock(soak?.elapsed)}</b><span className="hint">elapsed</span></div>
                  <div><b>{perf ? `${Math.round(perf.load * 100)}%` : '—'}</b><span className="hint">DSP now</span></div>
                  <div><b>{perf ? `${Math.round(perf.peak * 100)}%` : '—'}</b><span className="hint">peak block</span></div>
                  <div><b>{soak?.events ?? 0}</b><span className="hint">events</span></div>
                </div>
                <div className="row">
                  <input value={note} placeholder="Add a note to the log (e.g. switched to show B)" onChange={(e) => setNote(e.target.value)} style={{ flex: 1 }}
                    onKeyDown={(e) => { if (e.key === 'Enter' && note.trim()) { sendNative({ type: 'soak.event', text: note.trim() }); setNote(''); } }} />
                  <button disabled={!note.trim()} onClick={() => { sendNative({ type: 'soak.event', text: note.trim() }); setNote(''); }}>Add note</button>
                </div>
                <div className="row">
                  <button onClick={askReport}>Report so far</button>
                  <ConfirmButton ask="Stop the test?" title="Stop recording (the report stays available)" onConfirm={() => { sendNative({ type: 'soak.stop' }); askReport(); }}>
                    Stop recording
                  </ConfirmButton>
                </div>
              </>
            )}
            {!active && <button onClick={askReport}>Open the last report</button>}
          </>
        )}
        {viewing && (
          <>
            {report === undefined && <p className="hint">Working out the report…</p>}
            {report === null && <p className="hint">No soak test has been recorded yet.</p>}
            {report && (
              <>
                <div className="row">
                  <span className={'soak-verdict ' + (report.pass ? 'ok' : 'bad')}>{report.pass ? '✓ PASS' : '✕ FAIL'}</span>
                  <span className="hint">{fmtDuration(report.duration)}{active ? ' so far' : ''}</span>
                  <span style={{ flex: 1 }} />
                  <button className="go" onClick={() => sendNative({ type: 'soak.export', html, name: exportName })}>Export report…</button>
                  <button title="The raw data: one CSV row per second, and the event log" onClick={() => sendNative({ type: 'soak.reveal' })}>Show files</button>
                </div>
                <iframe className="soak-frame" title="Soak report" srcDoc={html} sandbox="allow-scripts" />
              </>
            )}
            <button onClick={() => setViewing(false)}>Back</button>
          </>
        )}
      </div>
    </div>
  );
}
