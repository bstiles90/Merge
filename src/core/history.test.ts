import { beforeAll, describe, expect, it } from 'vitest';
import { defaultState } from './defaults';
import { canRedo, canUndo, clearHistory, HISTORY_LEVELS, installHistory, redo, undo, withoutHistory } from './history';
import { useConsole } from './store';

let t = 0;
const later = () => (t += 1000);
const fader = () => useConsole.getState().channels[0].faderDb;
const setFader = (db: number) => useConsole.getState().updateChannel('ch1', { faderDb: db });

describe('undo / redo', () => {
  beforeAll(() => installHistory(() => t));

  it('undoes and redoes a change', () => {
    useConsole.getState().loadShow(defaultState());
    expect(canUndo()).toBe(false);
    const start = fader();
    later();
    setFader(-12);
    expect(canUndo()).toBe(true);
    undo();
    expect(fader()).toBe(start);
    redo();
    expect(fader()).toBe(-12);
    expect(canRedo()).toBe(false);
  });

  it('a fader drag is one step', () => {
    clearHistory();
    later();
    for (let i = 0; i < 20; i++) {
      t += 20;
      setFader(-20 + i);
    }
    undo();
    expect(canUndo()).toBe(false);
  });

  it('keeps 50 levels', () => {
    clearHistory();
    for (let i = 0; i < 70; i++) {
      later();
      setFader(-i);
    }
    let n = 0;
    while (undo()) n++;
    expect(n).toBe(HISTORY_LEVELS);
    expect(fader()).toBe(-19);
  });

  it('ignores live state and engine echoes, and a new change clears redo', () => {
    clearHistory();
    later();
    useConsole.getState().update((s) => ({ transport: { ...s.transport, position: 12 } }));
    useConsole.getState().update(() => ({ selected: { kind: 'channel', id: 'ch3' } }));
    withoutHistory(() => setFader(-3));
    expect(canUndo()).toBe(false);
    later();
    setFader(-4);
    undo();
    expect(fader()).toBe(-3);
    expect(useConsole.getState().transport.position).toBe(12); // undo doesn't move the playhead
    later();
    setFader(-5);
    expect(canRedo()).toBe(false);
  });

  it('opening a show clears history', () => {
    later();
    setFader(-7);
    useConsole.getState().loadShow(defaultState());
    expect(canUndo()).toBe(false);
  });
});
