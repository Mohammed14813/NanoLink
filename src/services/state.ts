// Fast state reads for polling: one status.cgi request instead of the three that readStatus() makes.
import { parseMain } from './airosView';
import type { RealConnection } from './real';

export interface QuickState { frequencyMHz: number | null; macs: string[]; count: number; }
export const normMac = (value: string | null | undefined) => (value ?? '').trim().toUpperCase();

export async function quickState(conn: RealConnection): Promise<QuickState> {
  const status = await conn.readStatusOnly();
  let view = parseMain(status, []);
  if (view.stations.length === 0) {
    const extra = await conn.readStationsOnly().catch(() => [] as unknown[]);
    if (extra.length) view = parseMain(status, extra);
  }
  const macs = view.stations.map((station) => normMac(station.mac.value)).filter(Boolean);
  return { frequencyMHz: view.frequencyMHz.value, macs, count: view.stations.length };
}
