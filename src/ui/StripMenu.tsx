// The channel strip menu (the ▾ in the strip header, or right-click the header): load a strip
// preset, save this strip as one, reset the strip, or clear the channel. Undo brings any of it back.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { clearChannel, resetChannel } from '../core/channels';
import { useConsole } from '../core/store';
import { addPreset, applyPreset, deletePreset, makePreset, usePresets } from '../core/stripPresets';
import type { Channel } from '../core/types';

export function StripMenu({ ch, anchor, onClose }: { ch: Channel; anchor: DOMRect; onClose: () => void }) {
  const list = usePresets((p) => p.list);
  const [q, setQ] = useState('');
  const [name, setName] = useState(ch.name);
  const [confirm, setConfirm] = useState<'reset' | 'clear' | string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 4 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let left = anchor.left, top = anchor.bottom + 4;
    if (left + r.width > innerWidth - 8) left = Math.max(8, innerWidth - r.width - 8);
    if (top + r.height > innerHeight - 8) top = Math.max(8, anchor.top - r.height - 4);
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
  const s = useConsole.getState;
  const shown = list.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));
  // the whole channel replaced (not merged: nothing of the old strip may linger), in one undo step
  const replace = (fn: (c: Channel) => Channel, unlink: boolean) =>
    s().update((st) => ({
      channels: st.channels.map((c) => (c.id === ch.id ? fn(c) : c)),
      ...(unlink ? { stereoLinks: st.stereoLinks.filter((l) => l.left !== ch.id && l.right !== ch.id) } : {}),
    }));
  const save = () => {
    addPreset(makePreset(s().channels.find((c) => c.id === ch.id) ?? ch, name || ch.name));
    onClose();
  };
  return createPortal(
    <div ref={box} className="strip-menu" style={{ left: pos.left, top: pos.top }} role="menu" aria-label={`${ch.name} strip`} onContextMenu={(e) => e.preventDefault()}>
      <div className="sm-title">{ch.id.replace('ch', '')} · {ch.name}</div>

      <div className="sm-section">Load preset</div>
      {list.length > 8 && (
        <input className="sm-search" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.stopPropagation()} placeholder={`Search ${list.length} presets`} autoFocus />
      )}
      <div className="sm-presets">
        {shown.map((p) => (
          <div key={p.id} className="sm-preset">
            <button className="sm-item" title={`${p.inserts.length} plugin${p.inserts.length === 1 ? '' : 's'}: ${p.inserts.map((i) => i.pluginName ?? 'Plugin').join(', ') || 'no plugins'} · gain, polarity, delay, pan`}
              onClick={() => { s().updateChannel(ch.id, (c) => applyPreset(c, p)); onClose(); }}>
              {p.name}<span className="sm-n">{p.inserts.length}</span>
            </button>
            <button className={'sm-del' + (confirm === p.id ? ' confirm' : '')} title="Delete preset" onClick={() => (confirm === p.id ? (deletePreset(p.id), setConfirm(null)) : setConfirm(p.id))}>
              {confirm === p.id ? 'Delete?' : '✕'}
            </button>
          </div>
        ))}
        {!list.length && <div className="sm-empty">No presets yet: save one below</div>}
        {list.length > 0 && !shown.length && <div className="sm-empty">No preset matches</div>}
      </div>

      <div className="sm-section">Save as preset</div>
      <div className="sm-save">
        <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') save(); }} aria-label="Preset name" />
        <button onClick={save} title="Plugins with their settings, gain, polarity, delay and pan (same name replaces)">Save</button>
      </div>

      <div className="sm-sep" />
      <button className={'sm-item danger' + (confirm === 'reset' ? ' confirm' : '')}
        title="Plugins, gain, polarity, delay, pan, fader, mute, sends, routing and groups back to a fresh channel. The name, colour and input stay. Undo brings it back."
        onClick={() => (confirm === 'reset' ? (replace(resetChannel, false), onClose()) : setConfirm('reset'))}>
        {confirm === 'reset' ? 'Click again to reset this strip' : 'Reset channel strip'}
      </button>
      <button className={'sm-item danger' + (confirm === 'clear' ? ' confirm' : '')}
        title="Everything, including the name and input: an empty, unused channel. Undo brings it back."
        onClick={() => (confirm === 'clear' ? (replace(clearChannel, true), onClose()) : setConfirm('clear'))}>
        {confirm === 'clear' ? 'Click again to clear the channel' : 'Clear channel completely'}
      </button>
    </div>,
    document.body,
  );
}
