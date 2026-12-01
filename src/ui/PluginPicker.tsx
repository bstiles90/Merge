// Plugin picker: a pop-up list to put a plugin in a rack slot, straight from the strip.
// Filter by format (VST3 / AU / VST / built-in), type to search, grouped by maker.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { listPlugins, type PluginDescriptor } from '../core/plugins';
import { insertOwner, sidechainSources, withSidechain } from '../core/sidechain';
import { useConsole } from '../core/store';
import { useNative } from '../native/bridge';
import { usePluginsVersion } from './NativePanel';

const fmtLabel = (f: string) => (f === 'builtin' ? 'Built-in' : f.toUpperCase());

/** Sidechain: which strip feeds this plugin's sidechain input (for plugins that have one). */
/** Where the key is taken from its source strip. */
const KEY_TAPS = [
  { id: 'input', label: 'Before its plugins', about: 'The source before its plugins: this plugin doesn\'t wait for that strip\'s plugin chain, so they run side by side (lightest on the CPU; fine for ducking like Trackspacer)' },
  { id: 'pre', label: 'Pre-fader', about: 'The source after its plugins, before its fader (waits for its plugin chain)' },
  { id: 'post', label: 'Post-fader', about: 'The source after its plugins and fader, mute included (waits for its plugin chain)' },
] as const;
const keyTap = (sc: { post?: boolean; input?: boolean }) => (sc.input ? 'input' : sc.post ? 'post' : 'pre');

export function SidechainRow({ slotId }: { slotId: string }) {
  const s = useConsole();
  const capable = useNative((st) => !!st.inserts[slotId]?.sidechain);
  const owner = insertOwner(s, slotId);
  const slot = owner && (owner.kind === 'main' ? s.main.inserts : owner.kind === 'channel' ? s.channels.find((c) => c.id === owner.id)?.inserts : s.buses.find((b) => b.id === owner.id)?.inserts)?.find((i) => i.id === slotId);
  if (!owner || !slot || (!capable && !slot.sidechain)) return null;
  const sc = slot.sidechain;
  const sources = sidechainSources(s, owner);
  const set = (next: typeof sc) => s.update((st) => withSidechain(st, slotId, next));
  return (
    <div className="pp-sidechain" title="The strip whose signal drives this plugin's sidechain (key) input, after its plugins: pre or post its fader">
      <span className="pp-sc-label">Sidechain</span>
      <select value={sc?.source ?? ''} onChange={(e) => set(e.target.value ? { source: e.target.value, post: sc?.post, input: sc?.input } : undefined)}>
        <option value="">None</option>
        {sources.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        {sc && !sources.some((x) => x.id === sc.source) && <option value={sc.source}>{sc.source} (not allowed here)</option>}
      </select>
      {sc && (
        <select className="sc-tap" value={keyTap(sc)} title={KEY_TAPS.find((t) => t.id === keyTap(sc))?.about}
          onChange={(e) => set({ source: sc.source, post: e.target.value === 'post', input: e.target.value === 'input' })}>
          {KEY_TAPS.map((t) => <option key={t.id} value={t.id} title={t.about}>{t.label}</option>)}
        </select>
      )}
      {!capable && <span className="hint">no sidechain input</span>}
    </div>
  );
}

export function PluginPicker({ anchor, onPick, onClose, title, onNone, onOpen, current, offline, onOffline, slotId }: {
  anchor: DOMRect;
  onPick: (p: PluginDescriptor) => void;
  onClose: () => void;
  title?: string;
  /** a used slot: "None" removes the plugin */
  onNone?: () => void;
  /** a used slot: open its window */
  onOpen?: () => void;
  /** the plugin in the slot now (marked in the list) */
  current?: string;
  /** the slot is switched off (not loaded); onOffline turns it on / off */
  offline?: boolean;
  onOffline?: () => void;
  /** a used slot: its sidechain source can be chosen here */
  slotId?: string;
}) {
  const version = usePluginsVersion();
  const nativeOn = useNative((st) => st.status === 'connected');
  const [q, setQ] = useState('');
  const [fmt, setFmt] = useState<string>('all');
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.right + 6, top: anchor.top });

  const all = useMemo(() => listPlugins().filter((p) => (nativeOn ? p.native : !p.native)), [version, nativeOn]);
  const formats = useMemo(() => [...new Set(all.map((p) => p.format))].sort(), [all]);
  const groups = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = all.filter((p) => (fmt === 'all' || p.format === fmt) && words.every((w) => `${p.name} ${p.vendor} ${p.category}`.toLowerCase().includes(w)));
    const key = (x: string) => x.toLowerCase();
    const byVendor = new Map<string, PluginDescriptor[]>();
    for (const p of hit) {
      const v = p.vendor || 'Unknown';
      (byVendor.get(v) ?? byVendor.set(v, []).get(v)!).push(p);
    }
    return { count: hit.length, list: [...byVendor.entries()].sort((a, b) => (key(a[0]) < key(b[0]) ? -1 : 1)).map(([v, arr]) => [v, arr.sort((a, b) => (key(a.name) < key(b.name) ? -1 : 1))] as const) };
  }, [all, q, fmt]);

  // keep the pop-up on screen
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let left = anchor.right + 6, top = anchor.top;
    if (left + r.width > innerWidth - 8) left = Math.max(8, anchor.left - r.width - 6);
    if (top + r.height > innerHeight - 8) top = Math.max(8, innerHeight - r.height - 8);
    setPos({ left, top });
  }, [anchor]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const onDown = (e: PointerEvent) => box.current && !box.current.contains(e.target as Node) && onClose();
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [onClose]);

  let shown = 0;
  const LIMIT = 400;
  return createPortal(
    <div className="plugin-picker" ref={box} style={pos} onClick={(e) => e.stopPropagation()}>
      <div className="pp-head">
        <b>{title ?? 'Add plugin'}</b>
        <span className="hint">{groups.count} of {all.length}</span>
      </div>
      <input autoFocus className="pp-search" placeholder="Search name or maker…" value={q} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && groups.list.length) onPick(groups.list[0][1][0]);
        }} />
      <div className="pp-formats">
        {['all', ...formats].map((f) => (
          <button key={f} className={'chip' + (fmt === f ? ' on' : '')} onClick={() => setFmt(f)}>{f === 'all' ? 'All' : fmtLabel(f)}</button>
        ))}
      </div>
      {slotId && <SidechainRow slotId={slotId} />}
      {(onNone || onOpen || onOffline) && (
        <div className="pp-slot-actions">
          {onOffline && (
            <button className={'pp-item' + (offline ? ' pp-turnon' : '')} onClick={onOffline}>
              <span className="pp-name">{offline ? 'Turn on' : 'Switch off'}</span>
              <span className="pp-fmt">{offline ? 'load it again' : 'unload, keep settings'}</span>
            </button>
          )}
          {onOpen && !offline && <button className="pp-item" onClick={onOpen}><span className="pp-name">Open window</span></button>}
          {onNone && <button className="pp-item pp-none" onClick={onNone}><span className="pp-name">None</span><span className="pp-fmt">remove</span></button>}
        </div>
      )}
      <div className="pp-list">
        {!all.length && <div className="hint pp-empty">{nativeOn ? 'No plugins yet: scan for plugins on the I/O page.' : 'Connect the engine to use your VST3 / AU plugins.'}</div>}
        {all.length > 0 && !groups.count && <div className="hint pp-empty">Nothing matches “{q}”.</div>}
        {groups.list.map(([vendor, arr]) => {
          if (shown >= LIMIT) return null;
          return (
            <div key={vendor} className="pp-group">
              <div className="pp-vendor">{vendor}</div>
              {arr.map((p) => {
                if (shown++ >= LIMIT) return null;
                return (
                  <button key={p.id} className={'pp-item' + (p.id === current ? ' on' : '')} onClick={() => onPick(p)} title={`${p.name} · ${p.vendor} · ${fmtLabel(p.format)} · ${p.category}`}>
                    <span className="pp-name">{p.name}</span>
                    <span className="pp-fmt">{fmtLabel(p.format)}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
        {groups.count > LIMIT && <div className="hint pp-empty">Showing the first {LIMIT}: type to narrow it down.</div>}
      </div>
    </div>,
    document.body,
  );
}

/** The sidechain choice on its own, from a plugin's SC tag on the strip. */
export function SidechainPopover({ anchor, slotId, onClose }: { anchor: DOMRect; slotId: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const name = useNative((st) => st.inserts[slotId]?.name);
  const [pos, setPos] = useState({ left: anchor.right + 6, top: anchor.top });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let left = anchor.right + 6, top = anchor.top - 8;
    if (left + r.width > innerWidth - 8) left = Math.max(8, anchor.left - r.width - 6);
    if (top + r.height > innerHeight - 8) top = Math.max(8, innerHeight - r.height - 8);
    setPos({ left, top: Math.max(8, top) });
  }, [anchor]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const onDown = (e: PointerEvent) => box.current && !box.current.contains(e.target as Node) && onClose();
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [onClose]);
  return createPortal(
    <div ref={box} className="plugin-picker sc-pop" style={{ left: pos.left, top: pos.top }} role="dialog" aria-label="Sidechain">
      <div className="pp-title">{name ? `${name}: sidechain` : 'Sidechain'}</div>
      <SidechainRow slotId={slotId} />
      <p className="hint sc-pop-hint">The strip this plugin listens to. Before its plugins is lightest on the CPU: this plugin doesn't have to wait for that strip's plugins. Pre / post fader: after its plugins.</p>
    </div>,
    document.body,
  );
}
