// The booth remote page's model (pure parts, tested).

import type { RemoteMeters, RemoteState } from '../native/remoteFeed';

export interface BoothModel {
  connected: boolean;
  /** control is possible on this console (a PIN is set) */
  controlOffered: boolean;
  /** this page entered the PIN */
  inControl: boolean;
  authError?: string;
  state: RemoteState | null;
  meters: RemoteMeters | null;
  /** when the last meter frame came in (ms) */
  metersAt: number;
}

export const initialModel: BoothModel = { connected: false, controlOffered: false, inControl: false, state: null, meters: null, metersAt: 0 };

/** One message from Merge applied to the page's model. */
export function boothReduce(m: BoothModel, msg: Record<string, unknown>, now: number): BoothModel {
  switch (msg.type) {
    case 'remote.hello':
      return { ...m, controlOffered: !!msg.control, inControl: msg.control ? m.inControl : false };
    case 'remote.state':
      return { ...m, state: msg.state as RemoteState };
    case 'remote.meters':
      return { ...m, meters: msg as unknown as RemoteMeters, metersAt: now };
    case 'remote.auth':
      return { ...m, inControl: !!msg.ok, authError: msg.ok ? undefined : msg.revoked ? 'The PIN was changed in Merge. Enter the new one.' : (msg.error as string) || undefined };
    default:
      return m;
  }
}

/** Meter fill 0..1 from dBFS (-60 at the bottom). */
export const meterFill = (db: number | undefined) => (db === undefined ? 0 : Math.min(1, Math.max(0, (db + 60) / 60)));

export const dbLabel = (db: number | null | undefined) => (db === null || db === undefined || !isFinite(db) ? '−∞' : `${db > 0 ? '+' : ''}${db.toFixed(1)}`);

export const lufsLabel = (x: number | null | undefined) => (x === null || x === undefined ? '—' : x.toFixed(1));

/** Merge's data is stale when no meters arrived for 2 s. */
export const isStale = (m: BoothModel, now: number) => m.connected && m.state !== null && now - m.metersAt > 2000;
