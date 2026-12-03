// Multi-channel campaign: for each frequency, change the main node's channel temporarily, wait for the units to
// come back, read/speed-test every valid unit, and ALWAYS put the original channel back at the end.
//
// The two device writes (set frequency, run Speed Test) are injected through DeviceActions. They are NOT
// implemented against a real device yet because their airOS endpoints are unconfirmed (see deviceActions.ts).
// Everything around them (original-channel backup, wait-for-recovery, rollback timeout, verification) is here
// and covered by a simulated test.

import { normMac, quickState, QuickState } from './state';
import type { RealConnection } from './real';
import type { UnitReading } from './fleet';
import type { SpeedResult, SpeedTarget } from './speedTypes';
import { ChannelNotAllowed, PendingConfig, SpeedTestError } from './speedTypes';
import { readingFrom } from './fleet';

export type { SpeedResult, SpeedTarget } from './speedTypes';
export interface DeviceActions {
  /** false when this environment cannot drive the device pages (e.g. not inside the Android app); the campaign refuses to start. */
  available: boolean;
  reason: string;
  /** Changes the main node's channel. Throws ChannelNotAllowed when the device does not offer the frequency. */
  setFrequency(main: RealConnection, mhz: number): Promise<void>;
  /** Optional: prepares the page session (kept open for the whole campaign so each step is a click, not a page load). */
  begin?(main: RealConnection): Promise<void>;
  /** Optional: closes what begin() opened. Always called when the campaign ends. */
  end?(): Promise<void>;
  /** Optional: the channels the device itself offers (they depend on country, width and extension) and its country code. */
  listChannels?(main: RealConnection): Promise<{ channels: number[]; country?: string }>;
  /** Optional: after a channel was measured (e.g. press Discard to leave a «Test» period at once). */
  afterChannel?(main: RealConnection): Promise<void>;
  /** Optional: runs before anything is changed; may fix harmless inconsistencies (e.g. sync the Wireless page with the radio). */
  prepare?(main: RealConnection, originalMHz: number): Promise<void>;
  /** Runs the main node's Speed Test tool toward a unit. */
  runSpeedTest(main: RealConnection, target: SpeedTarget): Promise<SpeedResult>;
}
/** Thrown by actions that are not wired to a confirmed device endpoint. Nothing was changed on the device. */
export class ActionsUnavailable extends Error {
  constructor(message: string) { super(message); this.name = 'ActionsUnavailable'; }
}

/** `connection` is optional: a unit may be reachable only through the main node's Speed Test tool. */
export interface CampaignUnit { key: string; name: string; target: SpeedTarget; mac?: string; connection?: RealConnection; }
export interface ChannelUnitResult {
  unitKey: string; unitName: string; unitIp?: string; ok: boolean; error?: string;
  reading?: UnitReading; speed?: SpeedResult;
}
export interface ChannelRun {
  frequencyMHz: number; startedAt: string;
  /** The units reappeared on this channel within the recovery timeout. */
  recovered: boolean; error?: string; units: ChannelUnitResult[];
  /** The frequency the radio REALLY had when the measurements were taken (read from status.cgi). */
  actualMHz?: number | null;
  /** The channel could not be tried (change failed or not offered): no measurements, nothing changed. */
  skipped?: boolean;
  /** Something the reader should know about this run (e.g. the radio did not retune, or moved during the measurement). */
  note?: string;
}
export interface CampaignOutcome {
  originalMHz: number | null;
  runs: ChannelRun[];
  /** true when the original channel was put back and verified (or when nothing was ever changed). */
  restored: boolean;
  restoreError?: string;
  /** Run-level remarks for the report. */
  notes?: string[];
  /** Set when the campaign did not run to the end (refused to start, stopped, rollback after a failure). */
  aborted?: string;
  /** The device was never written to. */
  untouched: boolean;
}
export interface CampaignOptions {
  main: RealConnection;
  units: CampaignUnit[];
  channels: number[];
  actions: DeviceActions;
  onProgress?: (message: string) => void;
  /** Called after every unit result so the UI can rank channels while the campaign is still running. */
  onUpdate?: (snapshot: CampaignOutcome) => void;
  shouldStop?: () => boolean;
  /** How long the units get to come back after a channel change before the campaign rolls back. */
  recoveryTimeoutMs?: number;
  /** Keep cycling through the channels until stopped (or until a whole pass gets no usable channel). */
  repeat?: boolean;
  /** true (default): a channel counts only when the radio really runs it. false («Change only»): carry on and record the real frequency. */
  verifyFrequency?: boolean;
  /** «Test» mode: the device returns to the previous channel by itself after each channel; wait for that before the next one. */
  autoRevert?: boolean;
  /** Supplies the channels for each pass (random mode). An empty list ends the campaign: every channel was tried. */
  nextChannels?: (available: { channels: number[] | null; country: string | null }) => number[];
  /** Extra wait after the units are back, so the link settles before it is measured. */
  settleMs?: number;
  /** Called with the original channel BEFORE anything is changed (so it can be persisted for crash recovery). */
  onOriginal?: (mhz: number) => void;
  /** Called when the run is over and the device is back on its original channel (or was never touched). */
  onSettledSafe?: () => void;
  /** Called when one channel is fully measured on all units. */
  onChannelDone?: (run: ChannelRun) => void;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runCampaign(options: CampaignOptions): Promise<CampaignOutcome> {
  try { await options.actions.begin?.(options.main); }
  catch (error) {
    return { originalMHz: null, runs: [], restored: true, untouched: true, aborted: `تعذر تجهيز جلسة صفحات الجهاز: ${error instanceof Error ? error.message : String(error)}` };
  }
  try { return await runCampaignInner(options); }
  finally { try { await options.actions.end?.(); } catch { /* ignore */ } }
}

async function runCampaignInner(options: CampaignOptions): Promise<CampaignOutcome> {
  const { main, units, channels, actions } = options;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => new Date());
  const progress = options.onProgress ?? (() => undefined);
  const update = () => options.onUpdate?.(JSON.parse(JSON.stringify(outcome)) as CampaignOutcome);
  const recoveryTimeoutMs = options.recoveryTimeoutMs ?? 120_000;
  const pollMs = options.pollMs ?? 2_000;
  const settleMs = options.autoRevert ? Math.min(options.settleMs ?? 10_000, 3_000) : (options.settleMs ?? 10_000); // a Test period lasts only ~30 s
  const verify = options.verifyFrequency !== false;
  const outcome: CampaignOutcome = { originalMHz: null, runs: [], restored: true, untouched: true };

  if (!actions.available) { outcome.aborted = actions.reason; return outcome; }
  if (!units.length) { outcome.aborted = 'لا توجد علب صحيحة البيانات لاختبارها.'; return outcome; }
  if (!channels.length && !options.nextChannels) { outcome.aborted = 'لم تُحدَّد قنوات للاختبار.'; return outcome; }

  /** One light read (status.cgi only) with a few retries: the loco M5 web server is slow. */
  const readNow = async (): Promise<QuickState | null> => {
    for (let i = 0; i < 3; i += 1) {
      try { return await quickState(main); } catch { /* retry */ }
      await sleep(1500);
    }
    return null;
  };

  // 1) Back up the original channel and see which of the tested units are linked right now.
  const first = await readNow();
  if (!first) { outcome.aborted = 'تعذر قراءة حالة العلبة الرئيسية قبل البدء. لم يُغيَّر شيء.'; return outcome; }
  outcome.originalMHz = first.frequencyMHz;
  if (outcome.originalMHz === null) { outcome.aborted = 'تعذر تحديد القناة الأصلية، فلا يمكن ضمان الرجوع إليها. لم يُغيَّر شيء.'; return outcome; }
  if (first.count === 0) { outcome.aborted = 'لا توجد محطات مرتبطة الآن؛ لن يبدأ الاختبار لأن الرجوع لا يمكن التحقق منه.'; return outcome; }
  const original = outcome.originalMHz;
  // "The units are back" means THE TESTED UNITS are linked again, not every station (phones and weak clients come and go).
  const expectedMacs = units.map((unit) => normMac(unit.mac)).filter((mac) => mac && first.macs.includes(mac));
  const expectedStations = first.count;
  const present = (state: QuickState) => (expectedMacs.length ? expectedMacs.every((mac) => state.macs.includes(mac)) : state.count >= expectedStations);
  const missing = units.filter((unit) => normMac(unit.mac) && !first.macs.includes(normMac(unit.mac)));
  if (missing.length) (outcome.notes ??= []).push(`هذه العلب غير مرتبطة بالعلبة الرئيسية الآن وقد تفشل قياساتها: ${missing.map((unit) => unit.name).join('، ')}.`);
  try {
    progress('التحقق من أن صفحة Wireless تطابق التردد الفعلي…');
    await actions.prepare?.(main, original);
  } catch (error) {
    outcome.aborted = `لم يبدأ الفحص: ${error instanceof Error ? error.message : String(error)}`;
    return outcome; // nothing was changed on the radio
  }
  options.onOriginal?.(original);
  // The device's own list of channels (its country/width/extension decide which exist): never try a channel it does not offer.
  let available: { channels: number[] | null; country: string | null } = { channels: null, country: null };
  try {
    progress('قراءة القنوات التي يقبلها جهازك…');
    const info = await actions.listChannels?.(main);
    if (info && info.channels.length) available = { channels: info.channels, country: info.country ?? null };
  } catch { /* optional: without it the not-offered channels are skipped one by one */ }

  /** Polls until the radio reports `targetMHz` (any frequency when null) with the tested units linked again. Leaves as soon as true. */
  const waitForRecovery = async (targetMHz: number | null): Promise<boolean> => {
    const end = Date.now() + recoveryTimeoutMs;
    while (Date.now() <= end) {
      const state = await readNow();
      if (state && (targetMHz === null || state.frequencyMHz === targetMHz) && present(state)) return true;
      await sleep(pollMs);
    }
    return false;
  };
  /** Waits only as long as the link needs: two consecutive reads with the same frequency and the units linked (max settleMs). */
  const settle = async (): Promise<void> => {
    const startedAt = Date.now();
    let previous = '';
    let stable = 0;
    while (Date.now() - startedAt < settleMs) {
      const state = await readNow();
      const key = state ? `${state.frequencyMHz}|${present(state)}` : 'x';
      stable = state && present(state) && key === previous ? stable + 1 : 0;
      previous = key;
      if (stable >= 2 && Date.now() - startedAt >= 1500) return;
      await sleep(1000);
    }
  };
  /** Is the radio on the original channel right now with the units linked? (read only) */
  const isOriginalNow = async (): Promise<boolean> => {
    const state = await readNow();
    return !!state && state.frequencyMHz === original && present(state);
  };

  /** Waits for ONE unit (by MAC) to be linked to the radio again (it may have been switched off). */
  const waitUnitLinked = async (mac: string, maxMs: number): Promise<boolean> => {
    const end = Date.now() + maxMs;
    for (;;) {
      const state = await readNow();
      if (state && state.macs.includes(mac)) return true;
      if (Date.now() >= end || options.shouldStop?.()) return false;
      await sleep(pollMs);
    }
  };

  // 2) Per-channel loop; the `finally` below restores the original channel whatever happens.
  let changedDevice = false;
  let consecutiveFailures = 0;
  let lastKnownMHz = original; // where the radio was after the last step that worked
  let noMoreChannels = false;
  let emptyPasses = 0;
  const droppedNotes = new Set<number>();
  try {
    do {
    let recoveredInPass = 0;
    const wanted = options.nextChannels ? options.nextChannels(available) : channels;
    const offered = available.channels;
    const batch = offered ? wanted.filter((mhz) => offered.includes(mhz)) : wanted;
    const dropped = wanted.filter((mhz) => !batch.includes(mhz) && !droppedNotes.has(mhz));
    if (dropped.length) { dropped.forEach((mhz) => droppedNotes.add(mhz)); (outcome.notes ??= []).push(`قنوات غير موجودة في قائمة جهازك${available.country ? ` (الدولة ${available.country})` : ''} فتُخطّيت: ${dropped.join(', ')}.`); }
    if (options.nextChannels && batch.length === 0 && wanted.length === 0) { (outcome.notes ??= []).push('كل القنوات المتاحة جُرّبت سابقاً؛ امسح سجل القنوات لإعادتها.'); noMoreChannels = true; break; }
    for (const target of batch) {
      if (options.shouldStop?.()) { outcome.aborted = 'أوقفت الاختبار يدويًا.'; break; }
      if (target === original) continue;
      const run: ChannelRun = { frequencyMHz: target, startedAt: now().toISOString(), recovered: false, units: [] };
      outcome.runs.push(run);
      progress(`تغيير التردد مؤقتًا إلى ${target} MHz…`);
      let changeError: unknown = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try { await actions.setFrequency(main, target); changeError = null; break; }
        catch (error) {
          changeError = error;
          if (error instanceof ActionsUnavailable || error instanceof PendingConfig || error instanceof ChannelNotAllowed) break; // retrying cannot help
          if (attempt < 3) { progress(`تعذر تغيير القناة (محاولة ${attempt}/3)، أعيد المحاولة…`); await sleep(3000); }
        }
      }
      if (changeError === null) { changedDevice = true; consecutiveFailures = 0; }
      else {
        const error = changeError;
        run.skipped = true;
        if (error instanceof ActionsUnavailable || error instanceof PendingConfig) { run.error = error.message; outcome.aborted = error.message; break; }
        if (error instanceof ChannelNotAllowed) { run.error = error.message; progress(error.message); continue; } // nothing changed: skip to the next channel
        run.error = `تعذر تغيير التردد بعد 3 محاولات: ${error instanceof Error ? error.message : String(error)}`;
        // The write may or may not have been applied: look at the radio before deciding what to do.
        const state = await readNow();
        const movedUnexpectedly = !state || state.frequencyMHz !== lastKnownMHz;
        if (movedUnexpectedly) changedDevice = true;
        consecutiveFailures += 1;
        if (movedUnexpectedly || consecutiveFailures >= 3) { outcome.aborted = 'توقف الفحص بعد فشل تغيير التردد؛ جارٍ التأكد من القناة الأصلية.'; break; }
        continue; // the radio did not move: harmless, try the next channel
      }
      progress(`انتظار عودة العلب على ${target} MHz…`);
      run.recovered = await waitForRecovery(verify ? target : null);
      if (!run.recovered) {
        run.error = `لم تعد العلب المختبَرة خلال المهلة على ${target} MHz.`;
        outcome.aborted = 'لم تعد العلب في المهلة؛ تم التراجع إلى القناة الأصلية بدل متابعة القنوات.';
        break;
      }
      if (settleMs > 0) { progress(`انتظار استقرار الرابط على ${target} MHz…`); await settle(); }
      run.actualMHz = (await readNow())?.frequencyMHz ?? null;
      if (run.actualMHz !== null) lastKnownMHz = run.actualMHz;
      if (run.actualMHz !== null && run.actualMHz !== target) run.note = `التردد الفعلي للراديو ${run.actualMHz} MHz وليس ${target} MHz: «Change» لم يغيّر التردد الذي يعمل به الراديو، فالقياسات أدناه لـ${run.actualMHz} MHz.`;
      for (const unit of units) {
        if (options.shouldStop?.()) break;
        progress(`فحص ${unit.name} على ${target} MHz…`);
        const result: ChannelUnitResult = { unitKey: unit.key, unitName: unit.name, unitIp: unit.target.ip, ok: false };
        const mac = normMac(unit.mac);
        for (let attempt = 1; attempt <= 2 && !result.ok; attempt += 1) {
          try {
            if (attempt === 1 && unit.connection) { // optional extra reading when the phone can reach the unit directly
              try { result.reading = readingFrom(await unit.connection.readStatus()); } catch { /* the Speed Test below is what counts */ }
            }
            result.speed = await actions.runSpeedTest(main, unit.target);
            result.ok = true;
            result.error = undefined;
          } catch (error) {
            result.error = error instanceof Error ? error.message : String(error);
            const final = error instanceof SpeedTestError && (error.kind === 'credentials' || error.kind === 'stopped');
            if (final || attempt === 2 || !mac) break;
            // The unit may have dropped off the radio (power cut, reboot, retune): wait for IT to come back, then try once more.
            progress(`${unit.name}: ينتظر عودة العلبة إلى الراديو…`);
            const linked = await waitUnitLinked(mac, Math.min(recoveryTimeoutMs, 90_000));
            if (!linked) { result.error = `${result.error} — ولم تعد العلبة إلى الراديو خلال المهلة.`; break; }
          }
        }
        run.units.push(result);
        update();
      }
      const endMHz = (await readNow())?.frequencyMHz ?? null;
      if (endMHz !== null && run.actualMHz !== null && run.actualMHz !== undefined && endMHz !== run.actualMHz) run.note = `${run.note ? `${run.note} ` : ''}تحرّك التردد أثناء القياس (من ${run.actualMHz} إلى ${endMHz} MHz): القياسات غير مستقرة.`;
      options.onChannelDone?.(run);
      recoveredInPass += 1;
      if (options.autoRevert) { // «Test» mode: leave the test period now and wait until the radio is back on the original channel
        progress('الرجوع إلى القناة الأصلية بعد التجربة…');
        try { await actions.afterChannel?.(main); } catch { /* the countdown ends the test anyway */ }
        if (!(await waitForRecovery(original))) { outcome.aborted = 'لم يرجع الراديو إلى القناة الأصلية بعد انتهاء التجربة في المهلة؛ جارٍ التأكد.'; break; }
        lastKnownMHz = original;
      }
    }
    if (!outcome.aborted && !noMoreChannels) {
      if (recoveredInPass > 0) emptyPasses = 0;
      else {
        emptyPasses += 1;
        // random mode: a batch whose channels the device did not offer is just skipped; only 3 empty batches in a row stop the run
        if (!options.nextChannels || emptyPasses >= 3) outcome.aborted = options.nextChannels ? 'لم تنجح أي قناة في 3 جولات متتالية؛ توقف الفحص.' : 'لم تنجح أي قناة في هذه الدورة؛ توقف التكرار.';
      }
    }
    } while (options.repeat && !outcome.aborted && !noMoreChannels && !options.shouldStop?.());
  } finally {
    // Whatever happened, make sure the radio is on the original channel (a failed write may still have moved it).
    const radioMoved = changedDevice || !(await isOriginalNow());
    if (radioMoved) {
      outcome.untouched = false;
      outcome.restored = false;
      for (let attempt = 1; attempt <= 3 && !outcome.restored; attempt += 1) {
        progress(`التحقق من القناة الأصلية ${original} MHz (محاولة ${attempt}/3)…`);
        if (await isOriginalNow()) { outcome.restored = true; break; } // the radio never left it: nothing to write
        try {
          await actions.setFrequency(main, original);
          outcome.restored = await waitForRecovery(original);
        } catch (error) {
          outcome.restoreError = error instanceof Error ? error.message : String(error);
          if (await isOriginalNow()) outcome.restored = true; // the write was refused but the radio is on the original anyway
        }
      }
    }
    // leave no pending page setting behind (page and radio must agree)
    try { await actions.prepare?.(main, original); } catch { /* best effort */ }
    if (outcome.untouched === false) {
      if (!outcome.restored) outcome.restoreError = `${outcome.restoreError ? `${outcome.restoreError} — ` : ''}لم يتأكد الرجوع إلى ${original} MHz. افتح العلبة الرئيسية يدويًا وأعد القناة فورًا.`;
      else outcome.restoreError = undefined;
    }
  }
  if (!verify && outcome.runs.length > 0 && outcome.runs.every((r) => r.actualMHz === original)) {
    (outcome.notes ??= []).push('الراديو بقي على القناة الأصلية في كل الدورات: «Change» وحده لم يغيّر التردد الفعلي، فكل القياسات لنفس القناة. فعّل «Change ثم Apply» لتجربة قنوات مختلفة فعلاً.');
  }
  if (outcome.untouched || outcome.restored) options.onSettledSafe?.();
  return outcome;
}

export function buildCampaignReport(outcome: CampaignOutcome): string {
  const lines: string[] = ['— نتائج الفحص عبر القنوات —'];
  lines.push(`القناة الأصلية: ${outcome.originalMHz ?? 'غير معروفة'} MHz`);
  if (outcome.aborted) lines.push(`ملاحظة: ${outcome.aborted}`);
  if (!outcome.untouched) lines.push(`إرجاع القناة الأصلية: ${outcome.restored ? 'تم وتحقق' : `لم يتأكد! ${outcome.restoreError ?? ''}`}`);
  lines.push('');
  for (const run of outcome.runs) {
    lines.push(`القناة ${run.frequencyMHz} MHz — عودة العلب: ${run.recovered ? 'نعم' : 'لا'}${run.error ? ` — ${run.error}` : ''}`);
    for (const unit of run.units) {
      if (!unit.ok) { lines.push(`  ${unit.unitName}: فشل — ${unit.error ?? ''}`); continue; }
      lines.push(`  ${unit.unitName}:`);
      unit.speed?.values.forEach((value) => lines.push(`    ${value.label}: ${value.value}`));
      if (unit.reading) lines.push(`    التردد المقروء: ${unit.reading.frequencyMHz ?? 'غير متاح'} MHz`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
