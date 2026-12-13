import { useEffect, useRef, useState, useCallback } from 'react';
import { faderDbToPos, faderPosToDb } from '../core/mix';
import type { RemoteStrip } from '../native/remoteFeed';
import { boothReduce, dbLabel, initialModel, isStale, lufsLabel, meterFill, type BoothModel } from './booth';

type Send = (msg: object) => void;

/** The booth remote: watches the Merge console over the network; with the PIN, rides faders and mutes. */
export function BoothApp() {
  const [model, setModel] = useState<BoothModel>(initialModel);
  const [now, setNow] = useState(() => Date.now());
  const [pinOpen, setPinOpen] = useState(false);
  const ws = useRef<WebSocket | null>(null);

  useEffect(() => {
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
      ws.current = sock;
      sock.onopen = () => setModel((m) => ({ ...m, connected: true }));
      sock.onmessage = (e) => {
        try {
          const msg = JSON.parse(String(e.data));
          setModel((m) => boothReduce(m, msg, Date.now()));
        } catch {
          /* not for us */
        }
      };
      sock.onclose = () => {
        setModel((m) => ({ ...m, connected: false, inControl: false }));
        if (!closed) retry = setTimeout(connect, 2000);
      };
    };
    connect();
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      closed = true;
      clearTimeout(retry);
      clearInterval(t);
      ws.current?.close();
    };
  }, []);

  const send: Send = useCallback((msg) => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(msg));
  }, []);

  const s = model.state;
  const control = model.inControl && !s?.locked;
  const stale = isStale(model, now);
  const meters = model.meters;
  const load = meters?.load;

  return (
    <div className="booth">
      <header className="booth-top">
        <div className="booth-title">
          <span className="booth-brand">Merge Booth</span>
          <span className="booth-show">{s?.showName ?? 'Waiting for Merge…'}</span>
        </div>
        <div className="booth-chips">
          <Chip kind={model.connected ? (stale ? 'warn' : 'ok') : 'bad'}>{model.connected ? (stale ? 'No data from Merge' : 'Connected') : 'Reconnecting…'}</Chip>
          {s?.device && <Chip>{`${s.device}${s.sampleRate ? ` · ${Math.round(s.sampleRate / 100) / 10} kHz` : ''}${s.bufferSize ? ` · ${s.bufferSize}` : ''}`}</Chip>}
          {load !== undefined && <Chip kind={load > 0.85 ? 'bad' : load > 0.6 ? 'warn' : undefined}>{`DSP ${Math.round(load * 100)}%`}</Chip>}
          {!!meters?.xruns && <Chip kind="bad">{`${meters.xruns} dropout${meters.xruns > 1 ? 's' : ''}`}</Chip>}
          {s?.recording && <Chip kind="bad">● Recording</Chip>}
          {s?.playing && !s.recording && <Chip kind="ok">▶ Playing</Chip>}
          {s && s.intel !== 'off' && <Chip kind="accent">{s.intel === 'ride' ? 'Intelligence riding' : 'Intelligence watching'}</Chip>}
          {s?.lineCheck && <Chip kind="warn">Line check</Chip>}
          {s?.pluginsBypassed && <Chip kind="warn">Plugins bypassed</Chip>}
          {s?.locked && <Chip kind="warn">Console locked</Chip>}
        </div>
        <div className="booth-loud" title="Program loudness: momentary, short-term, integrated (LUFS)">
          <span><small>M</small>{lufsLabel(meters?.loud[0])}</span>
          <span><small>S</small>{lufsLabel(meters?.loud[1])}</span>
          <span><small>I</small>{lufsLabel(meters?.loud[2])}</span>
        </div>
        <div className="booth-control">
          {model.inControl ? (
            <button className="booth-btn on" onClick={() => send({ type: 'remote.release' })} title="Stop controlling: back to view only">In control · Lock</button>
          ) : model.controlOffered ? (
            <button className="booth-btn" onClick={() => setPinOpen(true)}>View only · Unlock</button>
          ) : (
            <span className="booth-hint">View only</span>
          )}
        </div>
      </header>

      {!s ? (
        <div className="booth-empty">
          {model.connected ? 'Connected. Waiting for the console to send the mix…' : 'Looking for Merge on the network…'}
        </div>
      ) : (
        <main className="booth-body">
          <Section title="Channels" strips={s.channels} model={model} control={control} send={send} />
          {s.buses.length > 0 && <Section title="Buses" strips={s.buses} model={model} control={control} send={send} />}
          <div className="booth-row">
            {s.dcas.some((d) => d.name && !/^DCA \d+$/.test(d.name)) && (
              <Section title="DCAs" strips={s.dcas.filter((d) => d.name && !/^DCA \d+$/.test(d.name))} model={model} control={control} send={send} />
            )}
            <Section title="Main" strips={[s.main]} model={model} control={control} send={send} />
          </div>
        </main>
      )}

      {pinOpen && (
        <PinDialog
          error={model.authError}
          onClose={() => setPinOpen(false)}
          onSubmit={(pin) => send({ type: 'remote.auth', pin })}
          done={model.inControl}
        />
      )}
    </div>
  );
}

function Chip({ kind, children }: { kind?: 'ok' | 'warn' | 'bad' | 'accent'; children: React.ReactNode }) {
  return <span className={`booth-chip${kind ? ` ${kind}` : ''}`}>{children}</span>;
}

function Section({ title, strips, model, control, send }: { title: string; strips: RemoteStrip[]; model: BoothModel; control: boolean; send: Send }) {
  return (
    <section className="booth-section">
      <h2>{title}</h2>
      <div className="booth-strips">
        {strips.map((st) => (
          <Strip key={st.osc} strip={st} meter={st.meter ? model.meters?.m[st.meter] : undefined} control={control} send={send} />
        ))}
      </div>
    </section>
  );
}

function Strip({ strip, meter, control, send }: { strip: RemoteStrip; meter?: [number, number]; control: boolean; send: Send }) {
  const [drag, setDrag] = useState<number | null>(null);
  const track = useRef<HTMLDivElement>(null);
  const lastSent = useRef(0);
  const db = drag ?? strip.db;
  const pos = faderDbToPos(db === null ? -Infinity : db);

  const dbAt = (clientY: number) => {
    const r = track.current!.getBoundingClientRect();
    const p = 1 - (clientY - r.top) / r.height;
    const d = faderPosToDb(p);
    return isFinite(d) ? Math.round(d * 10) / 10 : -Infinity;
  };
  const sendDb = (d: number, force = false) => {
    const t = performance.now();
    if (!force && t - lastSent.current < 50) return;
    lastSent.current = t;
    send({ type: 'remote.osc', address: `${strip.osc}/fader`, args: [isFinite(d) ? d : -200] });
  };

  return (
    <div className={`booth-strip${strip.muted ? ' muted' : ''}`}>
      <div className="booth-strip-color" style={{ background: strip.color }} />
      <div className="booth-strip-name" title={strip.name}>{strip.name}</div>
      <div className="booth-strip-mid">
        <div className="booth-meter" title={meter ? `${meter[0]} / ${meter[1]} dBFS` : undefined}>
          <span style={{ height: `${meterFill(meter?.[0]) * 100}%` }} className={meter && meter[0] > -3 ? 'hot' : ''} />
          <span style={{ height: `${meterFill(meter?.[1]) * 100}%` }} className={meter && meter[1] > -3 ? 'hot' : ''} />
        </div>
        <div
          ref={track}
          className={`booth-fader${control ? ' live' : ''}`}
          onPointerDown={(e) => {
            if (!control) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            const d = dbAt(e.clientY);
            setDrag(d);
            sendDb(d, true);
          }}
          onPointerMove={(e) => {
            if (drag === null) return;
            const d = dbAt(e.clientY);
            setDrag(d);
            sendDb(d);
          }}
          onPointerUp={(e) => {
            if (drag === null) return;
            const d = dbAt(e.clientY);
            sendDb(d, true);
            setDrag(null);
          }}
          onPointerCancel={() => setDrag(null)}
        >
          <div className="booth-fader-zero" style={{ bottom: `${faderDbToPos(0) * 100}%` }} />
          <div className="booth-fader-cap" style={{ bottom: `calc(${pos * 100}% - 7px)` }} />
        </div>
      </div>
      <div className="booth-strip-db">
        {dbLabel(db)}
        {strip.intel ? <span className="booth-intel" title="Intelligence's ride on top of the fader">{`${strip.intel > 0 ? '+' : ''}${strip.intel}`}</span> : null}
      </div>
      <button
        className={`booth-mute${strip.mute ? ' on' : strip.muted ? ' implied' : ''}`}
        disabled={!control}
        onClick={() => send({ type: 'remote.osc', address: `${strip.osc}/mute`, args: [strip.mute ? 0 : 1] })}
        title={strip.muted && !strip.mute ? 'Muted by a mute group or DCA' : undefined}
      >
        Mute
      </button>
    </div>
  );
}

function PinDialog({ error, onClose, onSubmit, done }: { error?: string; onClose: () => void; onSubmit: (pin: string) => void; done: boolean }) {
  const [pin, setPin] = useState('');
  useEffect(() => {
    if (done) onClose();
  }, [done, onClose]);
  return (
    <div className="booth-modal" onClick={onClose}>
      <form
        className="booth-dialog"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (pin) onSubmit(pin);
        }}
      >
        <h3>Unlock control</h3>
        <p>Enter the PIN set in Merge (Setup, Booth remote).</p>
        <input autoFocus inputMode="numeric" type="password" value={pin} maxLength={8} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
        {error && <p className="booth-error">{error}</p>}
        <div className="booth-dialog-row">
          <button type="button" className="booth-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="booth-btn on" disabled={!pin}>Unlock</button>
        </div>
      </form>
    </div>
  );
}
