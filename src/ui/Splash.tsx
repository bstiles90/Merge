// The loading screen. At app start it first asks which show to open: the last session, a recent
// show, another show from disk, or a new one. Then it shows that show coming up: the audio engine
// on the device the show was last run on, its plugins (one at a time), and its audio files. It
// closes by itself once everything is in; "Continue in the background" closes it early.
// With no one at the computer (a restart before a service), the last session opens by itself
// after a short countdown.

import { useEffect, useState } from 'react';
import { useConsole } from '../core/store';
import { openLastSession, openRecentShow, openShowDialog, startNewShow, useNative } from '../native/bridge';

/** How long after the last plugin (or a show with none) the screen stays, so it doesn't flicker
 *  shut in the moment between the show opening and its first plugin starting to load. */
const SETTLE_MS = 1500;
/** unattended start: the last session opens by itself after this long */
const AUTO_OPEN_S = 20;

export function Splash() {
  const splash = useNative((n) => n.splash);
  if (!splash) return null;
  return splash.phase === 'pick' ? <Picker /> : <Loading />;
}

const when = (t: number) => {
  const d = new Date(t);
  const today = new Date();
  return d.toDateString() === today.toDateString() ? `today ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
};

function Picker() {
  const status = useNative((n) => n.status);
  const error = useNative((n) => n.error);
  const recent = useNative((n) => n.recentShows);
  const last = useNative((n) => n.lastSession);
  const [left, setLeft] = useState<number | null>(AUTO_OPEN_S);
  const ready = status === 'connected' && recent !== undefined;
  // the countdown runs only while nobody touches anything
  useEffect(() => {
    if (!ready || !last || left === null) return;
    if (left <= 0) {
      openLastSession();
      return;
    }
    const t = setTimeout(() => setLeft((x) => (x === null ? null : x - 1)), 1000);
    return () => clearTimeout(t);
  }, [ready, last, left]);
  const stop = () => setLeft(null);
  const choose = (fn: () => void) => () => {
    stop();
    fn();
  };
  return (
    <div className="splash" role="dialog" aria-label="Open a show" onPointerDown={stop} onKeyDown={stop}>
      <div className="splash-box picker">
        <div className="splash-logo">MERGE</div>
        {status === 'error' ? (
          <div className="splash-now">The audio engine isn’t responding{error ? `: ${error}` : ''}</div>
        ) : !ready ? (
          <div className="splash-now">Starting…</div>
        ) : (
          <>
            <div className="splash-now">Open a show</div>
            {last && (
              <button className="pick-item pick-last" onClick={choose(openLastSession)} autoFocus>
                <span className="pick-name">Continue where you left off</span>
                <span className="pick-meta">{last.name || 'Last session'} · {when(last.time)}</span>
                {left !== null && <span className="pick-auto">Opening in {left} s</span>}
              </button>
            )}
            {!!recent?.length && (
              <>
                <div className="pick-section">Recent shows</div>
                <div className="pick-list">
                  {recent.map((r) => (
                    <button key={r.path} className="pick-item" title={r.path} onClick={choose(() => openRecentShow(r.path))}>
                      <span className="pick-name">{r.name}</span>
                      <span className="pick-meta">{when(r.time)}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
            <div className="pick-actions">
              <button onClick={choose(openShowDialog)}>Open another show…</button>
              <button onClick={choose(startNewShow)}>New show</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Loading() {
  const splash = useNative((n) => n.splash)!;
  const status = useNative((n) => n.status);
  const error = useNative((n) => n.error);
  const load = useNative((n) => n.pluginLoad);
  const device = useNative((n) => n.device);
  const missingMedia = useNative((n) => n.missingMedia);
  const showName = useConsole((s) => s.showName);
  const strip = useConsole((s) => {
    const id = load?.strip;
    if (!id) return '';
    if (id === 'main') return 'Main LR';
    return (id.startsWith('bus') ? s.buses : s.channels).find((x) => x.id === id)?.name ?? id;
  });
  const close = () => useNative.setState({ splash: undefined });
  const engineReady = status === 'connected';
  const mediaBusy = splash.media === 'checking';
  const settled = engineReady && splash.showReady && !load && !mediaBusy;

  useEffect(() => {
    if (!settled) return;
    const t = setTimeout(() => {
      // still nothing loading: done
      if (!useNative.getState().pluginLoad) close();
    }, SETTLE_MS);
    return () => clearTimeout(t);
  }, [settled]);

  const pluginsDone = load ? load.done : settled ? 1 : 0;
  const pluginsTotal = load ? Math.max(1, load.total) : 1;
  const wrongDevice = !!splash.wantedDevice && !!device && (device.virtual || device.outputDevice !== splash.wantedDevice);
  const deviceText = !engineReady || !device
    ? undefined
    : (device.virtual ? 'No audio interface (virtual device)' : `${device.outputDevice ?? device.inputDevice ?? 'Audio device'} · ${Math.round(device.sampleRate / 100) / 10} kHz · ${device.bufferSize} samples`)
      + (wrongDevice ? ` (the show was set up on ${splash.wantedDevice}: not found)` : '');
  const steps: { label: string; state: 'done' | 'now' | 'wait'; detail?: string; warn?: boolean }[] = [
    { label: 'Show', state: splash.showReady ? 'done' : 'now', detail: splash.showReady ? showName : undefined },
    { label: 'Audio engine', state: engineReady ? 'done' : 'now', detail: status === 'error' ? error ?? 'Not reachable' : deviceText, warn: wrongDevice },
    {
      label: 'Plugins',
      state: settled ? 'done' : load ? 'now' : 'wait',
      detail: load ? `${load.done + 1} of ${load.total} · ${load.name}${strip ? ` on ${strip}` : ''}` : settled ? 'Ready' : undefined,
    },
    {
      label: 'Audio files',
      state: splash.media === 'checking' ? 'now' : splash.media === 'done' || splash.media === 'none' ? 'done' : 'wait',
      detail: splash.media === 'none' ? 'None in this show' : splash.media === 'checking' ? 'Finding them…' : missingMedia?.length ? `${missingMedia.length} missing (see the banner)` : 'All found',
      warn: !!missingMedia?.length,
    },
  ];
  const now = steps.find((x) => x.state === 'now');
  const progress = (steps.filter((x) => x.state === 'done').length + (load ? pluginsDone / pluginsTotal : 0)) / steps.length;
  return (
    <div className="splash" role="dialog" aria-label="Merge is loading" aria-live="polite">
      <div className="splash-box">
        <div className="splash-logo">MERGE</div>
        <div className="splash-now">{status === 'error' ? 'The audio engine isn’t responding' : now ? `${({ Show: 'Opening the show', 'Audio engine': 'Starting the audio engine', Plugins: 'Loading plugins', 'Audio files': 'Finding the audio files' } as Record<string, string>)[now.label]}…` : 'Ready'}</div>
        <div className="splash-bar"><span style={{ width: `${Math.round(progress * 100)}%` }} /></div>
        <ul className="splash-steps">
          {steps.map((x) => (
            <li key={x.label} className={x.state + (x.warn ? ' warn' : '')}>
              <span className="splash-mark">{x.state === 'done' ? (x.warn ? '!' : '✓') : x.state === 'now' ? '•' : ''}</span>
              <span className="splash-label">{x.label}</span>
              {x.detail && <span className="splash-detail" title={x.detail}>{x.detail}</span>}
            </li>
          ))}
        </ul>
        <button className="splash-skip" onClick={close}>Continue in the background</button>
      </div>
    </div>
  );
}
