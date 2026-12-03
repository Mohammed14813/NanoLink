// The full, ordered report: one text that can be copied or shared as is.
import type { CampaignOutcome, ChannelRun } from './campaign';
import { AUTH_LABEL, FleetUnit } from './fleet';
import { rankChannels, rankUnits } from './ranking';
import { signalQuality } from './airosView';

export interface ReportInput {
  generatedAt: Date;
  deviceLine: string;                 // e.g. "NanoStation loco M5 · v6.2.0"
  currentMHz: number | null;
  widthMHz: number | null;
  units: FleetUnit[];
  outcome: CampaignOutcome | null;
  settings: { applyMode: string; speedSec: number; settleSec: number; repeat: boolean; channels: number[] };
}

const line = (char: string, n = 34) => char.repeat(n);
const speedOf = (unit: { speed?: { values: Array<{ label: string; value: string }> } }) =>
  unit.speed?.values.map((value) => `${value.label} ${value.value}`).join(' | ') || 'تم';

export function describeRun(run: ChannelRun): string[] {
  const rows: string[] = [];
  const actual = run.actualMHz ?? run.frequencyMHz;
  const same = actual === run.frequencyMHz;
  const state = run.skipped ? 'لم تُجرَّب (لم يتغير شيء)' : run.recovered ? 'عادت العلب' : 'لم تعد العلب';
  rows.push(`▸ القناة ${run.frequencyMHz} MHz${same ? '' : `  (الفعلية: ${actual} MHz ⚠)`}  —  ${new Date(run.startedAt).toLocaleTimeString('ar')}  —  ${state}`);
  if (run.note) rows.push(`   ⚠ ${run.note}`);
  if (run.error) rows.push(`   ⚠ ${run.error}`);
  for (const unit of run.units) {
    rows.push(`   • ${unit.unitName}${unit.unitIp ? `  —  ${unit.unitIp}` : ''}`);
    rows.push(`        ${unit.ok ? speedOf(unit) : `فشل — ${unit.error ?? ''}`}`);
  }
  if (!run.units.length && !run.error) rows.push('   (لا قياسات)');
  return rows;
}

export function buildFullReport(input: ReportInput): string {
  const { outcome, units, settings } = input;
  const out: string[] = [];
  out.push(line('═'), 'تقرير NanoLink', line('═'));
  out.push(`التاريخ: ${input.generatedAt.toLocaleString('ar')}`);
  out.push(`العلبة الرئيسية: ${input.deviceLine}`);
  out.push(`القناة الحالية: ${input.currentMHz ?? 'غير متاح'} MHz${input.widthMHz ? ` — عرض ${input.widthMHz} MHz` : ''}`);
  if (outcome) out.push(`القناة الأصلية قبل الفحص: ${outcome.originalMHz ?? 'غير معروفة'} MHz${outcome.untouched ? '' : outcome.restored ? ' — رجعت وتم التحقق' : ' — ⚠ لم يتأكد الرجوع'}`);
  out.push('');

  if (outcome) {
    const channelRows = rankChannels(outcome);
    const rankings = rankUnits(outcome);
    const unit = channelRows[0]?.basis === 'speed' ? 'Mbps' : 'نقطة';
    out.push(line('─'), '1) الخلاصة', line('─'));
    out.push(channelRows.length ? `أنسب قناة لكل العلب معاً: ${channelRows[0].frequencyMHz} MHz — متوازن ${channelRows[0].balanced} | متوسط ${channelRows[0].avg} ${unit} | أضعف علبة ${channelRows[0].min}` : 'لا توجد قياسات كافية بعد لاختيار قناة.');
    if (outcome.aborted) out.push(`حالة الفحص: ${outcome.aborted}`);
    outcome.notes?.forEach((note) => out.push(`⚠ ${note}`));
    out.push('');
    if (channelRows.length) {
      out.push(line('─'), '2) ترتيب القنوات (الأقوى أولاً)', line('─'));
      channelRows.forEach((row, i) => {
        out.push(`${i + 1}) ${row.frequencyMHz} MHz — متوازن ${row.balanced} | متوسط ${row.avg} ${unit} | أضعف علبة ${row.min}${row.samples > 1 ? ` | ${row.samples} مرات` : ''}${row.complete ? '' : ' | ناقص: لم تُقَس كل العلب'}`);
        row.units.forEach((u) => out.push(`      ${u.name}: ${u.score}`));
      });
      out.push('');
    }
    if (rankings.length) {
      out.push(line('─'), '3) أقوى القنوات لكل علبة على حدة', line('─'));
      for (const u of rankings) {
        out.push(`${u.unitName}:`);
        u.ranked.slice(0, 5).forEach((r, i) => out.push(`   ${i + 1}) ${r.frequencyMHz} MHz — ${r.score}`));
      }
      out.push('');
    }
    out.push(line('─'), '4) نتائج كل قناة (الأحدث أولاً)', line('─'));
    if (!outcome.runs.length) out.push('(لا قنوات)');
    [...outcome.runs].reverse().forEach((run) => { out.push(...describeRun(run)); out.push(''); });
  }

  out.push(line('─'), `${outcome ? '5' : '1'}) حالة العلب`, line('─'));
  const active = units.filter((unit) => !unit.excluded);
  out.push(`العدد: ${units.length} — المفحوصة: ${active.length} — الصحيحة: ${active.filter((unit) => unit.auth === 'ok').length} — المستبعدة: ${units.length - active.length}`);
  units.forEach((unit, index) => {
    if (unit.excluded) { out.push(`${index + 1}) ${unit.name}: مستبعدة`); return; }
    const how = unit.auth === 'ok' ? (unit.via === 'tool' ? ' (عبر أداة Speed Test)' : unit.usedProtocol ? ` (مباشر ${unit.usedProtocol.toUpperCase()}:${unit.usedPort})` : '') : unit.message ? ` — ${unit.message}` : '';
    const sig = unit.signalDbm !== null ? ` | إشارة ${unit.signalDbm} dBm (${signalQuality(unit.signalDbm).label})` : '';
    out.push(`${index + 1}) ${unit.name}: ${AUTH_LABEL[unit.auth].text}${how}${sig}`);
    unit.speedSample?.values.forEach((value) => out.push(`     عند الفحص: ${value.label} ${value.value}`));
    unit.reading && out.push(`     ${unit.reading.model} | ${unit.reading.firmware}`);
  });
  out.push('');

  out.push(line('─'), `${outcome ? '6' : '2'}) الإعدادات المستخدمة`, line('─'));
  out.push(`طريقة تطبيق القناة: ${settings.applyMode}`);
  out.push(`مدة قياس السرعة: ${settings.speedSec} ث — انتظار الاستقرار: ${settings.settleSec} ث — التكرار: ${settings.repeat ? 'نعم' : 'لا'}`);
  out.push(`القنوات: ${settings.channels.length ? settings.channels.join(', ') : '—'}`);
  out.push('', 'ملاحظة: كلمات المرور لا تُكتب في هذا التقرير.');
  return out.join('\n');
}
