// Full capture of what the device exposes, as text files, so the whole picture can be studied offline:
// status JSON, every page of the web UI (HTML, sanitised), the device's own scripts, and a runtime snapshot of the
// key pages as the browser really shows them (JavaScript-filled selects, checkbox states, result boxes).
// Read only. Secrets are removed: password/key/token/user/SSID/serial fields and values, MACs and private IPs.
import { redactForSharing } from './airosView';
import { NEVER_OPEN } from './discovery';
import { saveTextFile, withWebSession } from './deviceWeb';
import type { RealConnection } from './real';

const SECRET_NAME = /pass|pwd|psk|secret|key|token|community|ssid|essid|user|serial|hostname|devname|latitude|longitude/i;
const SKIP_PAGE = /traceroute|pingtest_action|sptest_action|ipscan|dl-fw|update_check|crashlog|unms|signal_gui|glogo|\/help\/|\.png|\.gif|\.jpg|\.css/i;
const LIB_SCRIPT = /jquery|jqplot|flot|highcharts|chart|d3|moment|bootstrap/i;
const SNAPSHOT_PAGES = ['/link.cgi', '/sptest.cgi', '/network.cgi', '/advanced.cgi', '/services.cgi', '/system.cgi', '/ubnt.cgi', '/pingtest.cgi'];

export const scrubText = (text: string) => text
  .replace(/\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g, 'XX:XX:XX:XX:XX:XX')
  .replace(/\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\b/g, 'x.x.x.x');

/** Blanks the value in `name = "value"` / `"name": "value"` when the name looks like a secret or identity. */
function redactJs(js: string): string {
  return js.replace(/((?:["']?)[A-Za-z0-9_.\-]*(?:pass|pwd|psk|secret|key|token|community|ssid|essid|user|serial|hostname|latitude|longitude)[A-Za-z0-9_.\-]*(?:["']?)\s*[:=]\s*)(["'])(?:(?!\2)[^\\]|\\.)*\2/gi, '$1$2***$2');
}
export function sanitizeHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('input,textarea').forEach((el) => {
    const label = `${el.getAttribute('name') ?? ''} ${el.getAttribute('id') ?? ''}`;
    if ((el.getAttribute('type') ?? '').toLowerCase() === 'password' || SECRET_NAME.test(label)) {
      if (el.tagName === 'TEXTAREA') el.textContent = '***'; else el.setAttribute('value', '***');
    }
  });
  doc.querySelectorAll('script:not([src])').forEach((script) => { script.textContent = redactJs(script.textContent ?? ''); });
  return doc.documentElement.outerHTML;
}

export interface DumpHooks { onProgress?: (message: string) => void; shouldStop?: () => boolean; }
export interface DumpFile { name: string; text: string; }

function sameOriginPath(raw: string | null): string | null {
  const clean = (raw ?? '').trim().replace(/^https?:\/\/[^/]+/i, '').replace(/^\.\//, '');
  if (!clean || clean.startsWith('#') || /^(javascript|mailto):/i.test(clean)) return null;
  if (!/^\/?[A-Za-z0-9_\-./]+\.(?:cgi|html?|js)(?:\?[A-Za-z0-9_=&.\-]*)?$/i.test(clean)) return null;
  return clean.startsWith('/') ? clean : `/${clean}`;
}

export async function buildDump(conn: RealConnection, units: string[], hooks: DumpHooks = {}): Promise<DumpFile[]> {
  const say = hooks.onProgress ?? (() => undefined);
  const stopped = () => hooks.shouldStop?.() === true;
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const sections: Array<{ title: string; body: string }> = [];
  const add = (title: string, body: string) => sections.push({ title, body: scrubText(body) });

  const first = conn.initialSnapshot;
  add('SUMMARY', [`NanoLink full capture ${new Date().toISOString()}`, `flavor=${conn.flavor} family=${conn.family} model=${first.model} firmware=${first.firmware}`, ...units].join('\n'));
  add('STATUS JSON at connect time (redacted)', JSON.stringify(redactForSharing({ publicInfo: first.publicInfo, status: first.status }), null, 1));

  // Everything below is read through ONE signed-in hidden WebView, so it does not depend on the app's own session.
  await withWebSession(conn, async (web) => {
    say('قراءة قائمة صفحات الجهاز…');
    const parser = new DOMParser();
    const index = await web.get('/index.cgi');
    const indexDoc = parser.parseFromString(index.text, 'text/html');
    const found = new Set<string>(['/index.cgi', '/link.cgi', '/network.cgi', '/advanced.cgi', '/services.cgi', '/system.cgi', '/ubnt.cgi', '/sptest.cgi', '/pingtest.cgi']);
    indexDoc.querySelectorAll('a[href],iframe[src],frame[src]').forEach((el) => { const p = sameOriginPath(el.getAttribute('href') ?? el.getAttribute('src')); if (p) found.add(p); });
    for (const m of index.text.matchAll(/["']([A-Za-z0-9_\-./]+\.cgi(?:\?[A-Za-z0-9_=&.\-]*)?)["']/g)) { const p = sameOriginPath(m[1]); if (p) found.add(p); }
    const pages = [...found].filter((p) => p.endsWith('.cgi') || /\.html?$/.test(p.split('?')[0])).filter((p) => !NEVER_OPEN.test(p) && !SKIP_PAGE.test(p)).slice(0, 45);
    add('PAGE LIST', pages.join('\n'));

    // live snapshots first: they matter most (JavaScript-filled selects, checkbox states, result boxes)
    const snaps: string[] = [];
    for (let i = 0; i < SNAPSHOT_PAGES.length && !stopped(); i += 1) {
      say(`لقطة حيّة ${i + 1} من ${SNAPSHOT_PAGES.length}: ${SNAPSHOT_PAGES[i]}`);
      try { snaps.push(`\n===== ${SNAPSHOT_PAGES[i]} =====\n${JSON.stringify(await web.snapshot(SNAPSHOT_PAGES[i]))}`); }
      catch (error) { snaps.push(`\n===== ${SNAPSHOT_PAGES[i]} =====\nERROR: ${error instanceof Error ? error.message : String(error)}`); }
    }
    add('LIVE PAGE SNAPSHOTS (as the browser shows them after JavaScript)', snaps.join('\n'));

    const scripts = new Set<string>();
    const htmlParts: string[] = [];
    for (let i = 0; i < pages.length && !stopped(); i += 1) {
      say(`صفحة ${i + 1} من ${pages.length}: ${pages[i]}`);
      try {
        const page = await web.get(pages[i]);
        const doc = parser.parseFromString(page.text, 'text/html');
        doc.querySelectorAll('script[src]').forEach((el) => { const p = sameOriginPath(el.getAttribute('src')); if (p && p.endsWith('.js') && !LIB_SCRIPT.test(p)) scripts.add(p); });
        htmlParts.push(`\n===== ${pages[i]} (HTTP ${page.status}, ${page.type}) =====\n${page.status === 200 ? sanitizeHtml(page.text).slice(0, 160_000) : '(no body)'}`);
      } catch (error) { htmlParts.push(`\n===== ${pages[i]} =====\nERROR: ${error instanceof Error ? error.message : String(error)}`); }
    }
    add('PAGES (sanitised HTML)', htmlParts.join('\n'));

    const jsParts: string[] = [];
    const scriptList = [...scripts].slice(0, 30);
    for (let i = 0; i < scriptList.length && !stopped(); i += 1) {
      say(`سكربت ${i + 1} من ${scriptList.length}: ${scriptList[i]}`);
      try { const file = await web.get(scriptList[i]); jsParts.push(`\n===== ${scriptList[i]} (HTTP ${file.status}, ${file.text.length} chars) =====\n${file.status === 200 ? file.text : '(no body)'}`); }
      catch (error) { jsParts.push(`\n===== ${scriptList[i]} =====\nERROR: ${error instanceof Error ? error.message : String(error)}`); }
    }
    add('SCRIPTS (device JavaScript)', jsParts.join('\n'));

    try { const status = await web.get('/status.cgi'); add('STATUS JSON now (raw text, scrubbed)', status.status === 200 ? status.text.slice(0, 60_000) : `HTTP ${status.status}`); } catch { /* optional */ }
  });
  if (stopped()) add('NOTE', 'The capture was stopped before it finished.');

  // split into files of at most ~600 KB
  const files: DumpFile[] = [];
  let current = '';
  const flush = () => { if (current) { files.push({ name: `nanolink-dump-${stamp}-${files.length + 1}.txt`, text: current }); current = ''; } };
  for (const section of sections) {
    const block = `\n\n######## ${section.title} ########\n${section.body}`;
    if (block.length > 600_000) {
      flush();
      for (let at = 0; at < block.length; at += 600_000) { current = block.slice(at, at + 600_000); flush(); }
    } else {
      if (current.length + block.length > 600_000) flush();
      current += block;
    }
  }
  flush();
  return files;
}

export async function captureAndSave(conn: RealConnection, units: string[], hooks: DumpHooks = {}): Promise<Array<{ path: string; bytes: number }>> {
  const files = await buildDump(conn, units, hooks);
  const saved: Array<{ path: string; bytes: number }> = [];
  for (const file of files) { hooks.onProgress?.(`حفظ ${file.name}…`); saved.push(await saveTextFile(file.name, file.text)); }
  return saved;
}
