// The loading screen: while Merge starts (the audio engine, the last show, its plugins one at a
// time) and when a show is opened. One clear picture of where start-up is, instead of the console
// filling in piece by piece behind it. It closes by itself once everything is in; "Continue in
// the background" closes it early (the top bar's loading chip keeps counting).

import { useEffect } from 'react';
import { useConsole } from '../core/store';
import { useNative } from '../native/bridge';

/** How long after the last plugin (or a show with none) the screen stays, so it doesn't flicker
 *  shut in the moment between the show opening and its first plugin starting to load. */
const SETTLE_MS = 1500;

export function Splash() {
  const splash = useNative((n) => n.splash);
  const status = useNative((n) => n.status);
  const error = useNative((n) => n.error);
  const load = useNative((n) => n.pluginLoad);
  const device = useNative((n) => n.device);
  const showName = useConsole((s) => s.showName);
  const strip = useConsole((s) => {
    const id = load?.strip;
    if (!id) return '';
    if (id === 'main') return 'Main LR';
    return (id.startsWith('bus') ? s.buses : s.channels).find((x) => x.id === id)?.name ?? id;
  });
  const close = () => useNative.setState({ splash: undefined });
  const engineReady = status === 'connected';
  const settled = !!splash && engineReady && splash.showReady && !load;

  useEffect(() => {
    if (!settled) return;
    const t = setTimeout(() => {
      // still nothing loading: done
      if (!useNative.getState().pluginLoad) close();
    }, SETTLE_MS);
    return () => clearTimeout(t);
  }, [settled]);

  if (!splash) return null;
  const pluginsDone = !!load ? load.done : settled ? 1 : 0;
  const pluginsTotal = load ? Math.max(1, load.total) : 1;
  const steps: { label: string; state: 'done' | 'now' | 'wait'; detail?: string }[] = [
    {
      label: 'Audio engine',
      state: engineReady ? 'done' : 'now',
      detail: status === 'error' ? error ?? 'Not reachable' : engineReady && device ? (device.virtual ? 'No audio interface (virtual device)' : `${device.outputDevice ?? device.inputDevice ?? 'Audio device'} · ${Math.round(device.sampleRate / 100) / 10} kHz · ${device.bufferSize} samples`) : undefined,
    },
    { label: 'Show', state: splash.showReady ? 'done' : engineReady ? 'now' : 'wait', detail: splash.showReady ? showName : undefined },
    {
      label: 'Plugins',
      state: settled ? 'done' : load ? 'now' : 'wait',
      detail: load ? `${load.done + 1} of ${load.total} · ${load.name}${strip ? ` on ${strip}` : ''}` : settled ? 'Ready' : undefined,
    },
  ];
  const now = steps.find((x) => x.state === 'now');
  const progress = (steps.filter((x) => x.state === 'done').length + (load ? pluginsDone / pluginsTotal : 0)) / steps.length;
  return (
    <div className="splash" role="dialog" aria-label="Merge is loading" aria-live="polite">
      <div className="splash-box">
        <div className="splash-logo">MERGE</div>
        <div className="splash-now">{status === 'error' ? 'The audio engine isn’t responding' : now ? `${now.label === 'Plugins' ? 'Loading plugins' : now.label === 'Show' ? 'Opening the show' : 'Starting the audio engine'}…` : 'Ready'}</div>
        <div className="splash-bar"><span style={{ width: `${Math.round(progress * 100)}%` }} /></div>
        <ul className="splash-steps">
          {steps.map((x) => (
            <li key={x.label} className={x.state}>
              <span className="splash-mark">{x.state === 'done' ? '✓' : x.state === 'now' ? '•' : ''}</span>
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
