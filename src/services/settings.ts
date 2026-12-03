// Waiting limits shared by the connect screen and the tools (saved on the phone).
export interface Timeouts { auto: boolean; deviceSec: number; toolSec: number; recoverySec: number; speedSec: number; verifySec: number; }
export const DEFAULT_TIMEOUTS: Timeouts = { auto: true, deviceSec: 30, toolSec: 180, recoverySec: 120, speedSec: 10, verifySec: 15 };
const KEY = 'nanolink.timeouts';

export function readTimeouts(): Timeouts {
  try { return { ...DEFAULT_TIMEOUTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Timeouts>) }; } catch { return DEFAULT_TIMEOUTS; }
}
export function writeTimeouts(value: Timeouts): void {
  try { localStorage.setItem(KEY, JSON.stringify(value)); } catch { /* storage unavailable */ }
}
export const clampSec = (value: string, min: number, max: number, fallback: number) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback;
};

/**
 * In automatic mode the limits are derived, not typed: each wait is only a CEILING, and every step leaves as soon as its
 * condition is met (box appeared, units linked again, frequency stable), so generous ceilings cost nothing when all is well.
 */
export function effective(t: Timeouts): Timeouts {
  if (!t.auto) return t;
  return { ...t, deviceSec: Math.max(30, t.deviceSec), verifySec: 15, toolSec: t.speedSec + 15 + 75, recoverySec: 90 };
}
