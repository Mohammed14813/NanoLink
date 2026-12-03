// Which channels were already tried (kept on the phone), a random picker that avoids them, and the last results.
import type { CampaignOutcome } from './campaign';

export interface ChannelHistoryEntry { mhz: number; at: string; status: 'ok' | 'failed'; score?: number; basis?: 'speed' | 'link'; }
const HISTORY_KEY = 'nanolink.channelHistory';
const OUTCOME_KEY = 'nanolink.lastOutcome';

export function readHistory(): ChannelHistoryEntry[] {
  try { const list = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]') as ChannelHistoryEntry[]; return Array.isArray(list) ? list : []; } catch { return []; }
}
export function writeHistory(list: ChannelHistoryEntry[]): void {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(-400))); } catch { /* storage unavailable */ }
}
export function recordChannel(entry: ChannelHistoryEntry): ChannelHistoryEntry[] {
  const next = [...readHistory().filter((item) => item.mhz !== entry.mhz), entry];
  writeHistory(next);
  return next;
}
export function clearHistory(): void { try { localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ } }

/**
 * Random choice among the channels NOT tried before. Spread out: a candidate closer than `minSpacing` MHz to one already
 * chosen is used only if there is nothing else (neighbouring channels overlap, so they teach less).
 */
export function pickRandomChannels(pool: number[], tried: Set<number>, count: number, rng: () => number = Math.random, minSpacing = 0): number[] {
  const candidates = [...new Set(pool)].filter((mhz) => !tried.has(mhz));
  for (let i = candidates.length - 1; i > 0; i -= 1) { const j = Math.floor(rng() * (i + 1)); [candidates[i], candidates[j]] = [candidates[j], candidates[i]]; }
  const chosen: number[] = [];
  const rest: number[] = [];
  for (const mhz of candidates) {
    if (chosen.length < count && (minSpacing <= 0 || chosen.every((other) => Math.abs(other - mhz) >= minSpacing))) chosen.push(mhz); else rest.push(mhz);
  }
  for (const mhz of rest) { if (chosen.length >= count) break; chosen.push(mhz); }
  return chosen;
}

export function saveOutcome(outcome: CampaignOutcome): void {
  try { localStorage.setItem(OUTCOME_KEY, JSON.stringify({ ...outcome, runs: outcome.runs.slice(-80) })); } catch { /* storage unavailable */ }
}
export function loadOutcome(): CampaignOutcome | null {
  try { const raw = localStorage.getItem(OUTCOME_KEY); return raw ? (JSON.parse(raw) as CampaignOutcome) : null; } catch { return null; }
}
