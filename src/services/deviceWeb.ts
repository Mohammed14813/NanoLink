// Drives the device's OWN web pages (Wireless, Speed Test) in a hidden WebView, so the page's JavaScript does what
// it does in a browser. The app only fills fields and clicks the same buttons a person would:
//   - channel: choose the frequency on the Wireless page and press «Change» (no Apply)
//   - Speed Test: destination IP, user, password, remote web port, then «Run Test»
import { Capacitor, registerPlugin } from '@capacitor/core';
import { quickState } from './state';
import type { RealConnection } from './real';
import { ChannelNotAllowed, PendingConfig, SpeedResult, SpeedTarget, SpeedTestError } from './speedTypes';

interface DeviceWebPlugin {
  open(options: { id?: string; url: string; cookies: string[]; tlsPin?: string; timeoutMs?: number }): Promise<void>;
  eval(options: { id?: string; script: string }): Promise<{ value: string }>;
  close(options?: { id?: string }): Promise<void>;
  saveText(options: { name: string; text: string }): Promise<{ path: string; bytes: number }>;
}
const DeviceWeb = registerPlugin<DeviceWebPlugin>('DeviceWeb');
/** Which hidden page evalJson() talks to ('main' for one-off reads; 'link' / 'test' while a campaign session is open). */
let activeId = 'main';

/** test = Change, then the page's own «Test» button next to Apply (applies for about 30 s, then the device reverts by itself). change = press «Change» only and carry on (the real frequency is recorded by the caller); strict = Change only, stop if the radio did not retune; auto-apply = Change, then Apply if the radio did not retune. */
export type ApplyMode = 'change' | 'strict' | 'auto-apply' | 'test';

/** Adjustable from the UI (fields «المهلات»). */
export const webSettings = { toolTimeoutMs: 180_000, deviceTimeoutMs: 30_000, speedSeconds: 15, verifySeconds: 15, applyMode: 'change' as ApplyMode, applyWaitSeconds: 30 };

export const deviceWebAvailable = (): boolean => Capacitor.isPluginAvailable('DeviceWeb');
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `body` is a function body returning a JSON-serialisable value. */
async function evalJson<T>(body: string): Promise<T | null> {
  const { value } = await DeviceWeb.eval({ id: activeId, script: `(function(){try{return JSON.stringify((function(){${body}})());}catch(e){return JSON.stringify({__error:String(e&&e.message||e)});}})()` });
  if (!value || value === 'null') return null;
  const text = JSON.parse(value) as string; // evaluateJavascript hands back the returned string JSON-encoded
  const parsed = text ? (JSON.parse(text) as T & { __error?: string }) : null;
  if (parsed && typeof parsed === 'object' && '__error' in parsed && parsed.__error) throw new Error(`خطأ داخل صفحة الجهاز: ${parsed.__error}`);
  return parsed;
}
async function waitFor<T>(body: string, done: (value: T | null) => boolean, timeoutMs: number, everyMs = 1000): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  let last: T | null = null;
  while (Date.now() < end) {
    try { last = await evalJson<T>(body); if (done(last)) return last; } catch { /* the page is navigating: try again */ }
    await sleep(everyMs);
  }
  return last;
}

/** Signs in inside the page like a person: User Name, Password, the login button. Works whatever the form markup. */
async function ensureLoggedIn(path: string, session: ReturnType<RealConnection['webSession']>): Promise<void> {
  const probe = `var onLogin=/login\\.cgi/.test(location.pathname)||/^\\s*login\\s*$/i.test(document.title);return {login:onLogin,href:location.pathname,title:document.title,text:(document.body?document.body.innerText:'').replace(/\\s+/g,' ').slice(0,160),hasPass:!!document.querySelector('input[type=password]')};`;
  const state = await evalJson<{ login: boolean; href: string; title: string; text: string; hasPass: boolean }>(probe);
  if (!state?.login) return;
  if (!state.hasPass) throw new Error(`فتحت العلبة صفحة دخول بلا حقل باسورد (${state.href} — «${state.title}» — ${state.text}).`);
  await evalJson(`function fire(e){e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));}var p=document.querySelector('input[type=password]');var u=document.querySelector('input[name=username]')||document.getElementById('username')||document.querySelector('input[type=text]');if(!u||!p)return {ok:false};u.value=${JSON.stringify(session.username)};fire(u);p.value=${JSON.stringify(session.password)};fire(p);var f=p.form||u.form;var b=(f&&f.querySelector('input[type=submit],button[type=submit],input[type=image]'))||document.querySelector('input[type=submit],#login,#loginbtn,button[type=submit]');setTimeout(function(){if(b){b.click();}else if(f){f.submit();}},150);return {ok:true};`);
  // wait until the login page is left
  const after = await waitFor<{ login: boolean; rs: string }>(`return {login:/login\\.cgi/.test(location.pathname)||/^\\s*login\\s*$/i.test(document.title),rs:document.readyState};`, (v) => !!v && !v.login && v.rs === 'complete', 45_000, 1500);
  if (!after || after.login) {
    const now = await evalJson<{ text: string }>(`return {text:(document.body?document.body.innerText:'').replace(/\\s+/g,' ').slice(0,200)};`).catch(() => null);
    throw new Error(`بقيت العلبة على صفحة الدخول بعد إرسال اليوزر والباسورد (${now?.text ?? '—'}). غالبًا الباسورد خطأ أو بلغت العلبة حدّ الجلسات؛ سجّل خروج من واجهة العلبة في المتصفح وأعد المحاولة.`);
  }
  await evalJson(`setTimeout(function(){location.href=${JSON.stringify(path)};},50);return 1;`);
  await sleep(1500);
  await waitFor<{ rs: string }>(`return {rs:document.readyState};`, (v) => v?.rs === 'complete', 45_000, 1000);
}

/* ───── page sessions ─────
 * One-off: open a page, work, close it. Campaign: beginWebSession() keeps one hidden page per task open ('link' = Wireless,
 * 'test' = Speed Test) so each step is a click on an already loaded page instead of a page load on a slow device. */
interface OpenSession { conn: RealConnection; views: Set<string>; }
let sessionState: OpenSession | null = null;
const VIEW_FOR: Record<string, string> = { '/link.cgi': 'link', '/sptest.cgi': 'test' };
const LOGIN_PROBE = `var onLogin=/login\\.cgi/.test(location.pathname)||/^\\s*login\\s*$/i.test(document.title);return {login:onLogin};`;

export async function beginWebSession(conn: RealConnection): Promise<void> {
  if (!deviceWebAvailable()) throw new Error('هذه الميزة تعمل داخل تطبيق أندرويد فقط.');
  await endWebSession();
  try { await conn.readStatusOnly(); } catch { /* the pages sign in by themselves if the cookies are stale */ }
  sessionState = { conn, views: new Set() };
}
export async function endWebSession(): Promise<void> {
  const open = sessionState;
  sessionState = null;
  activeId = 'main';
  if (open) for (const id of open.views) { try { await DeviceWeb.close({ id }); } catch { /* ignore */ } }
}

async function navigateView(path: string): Promise<void> {
  await evalJson(`window.__nl=1;setTimeout(function(){location.href=${JSON.stringify(path)};},30);return 1;`);
  await sleep(800);
  await waitFor<{ gone: boolean; rs: string }>(`return {gone:typeof window.__nl==='undefined',rs:document.readyState};`, (v) => !!v && v.gone && v.rs === 'complete', 90_000, 500);
}

async function withPage<T>(conn: RealConnection, path: string, work: () => Promise<T>): Promise<T> {
  if (!deviceWebAvailable()) throw new Error('هذه الميزة تعمل داخل تطبيق أندرويد فقط.');
  const openTimeout = Math.max(60_000, webSettings.deviceTimeoutMs * 2);
  const live = sessionState;
  if (live && live.conn === conn) { // campaign session: reuse the page that is already open
    const id = VIEW_FOR[path] ?? 'main';
    const session = conn.webSession();
    activeId = id;
    try {
      if (!live.views.has(id)) {
        await DeviceWeb.open({ id, url: `${session.baseUrl}${path}`, cookies: session.cookies, tlsPin: session.tlsPin || undefined, timeoutMs: openTimeout });
        live.views.add(id);
        await ensureLoggedIn(path, session);
      } else {
        const probe = await evalJson<{ login: boolean }>(LOGIN_PROBE).catch(() => null);
        if (!probe || probe.login) { await navigateView(path); await ensureLoggedIn(path, session); } // the page died or the session dropped
      }
      return await work();
    } catch (error) {
      // a view that failed in the middle may be in any state: drop it, the next step opens a clean one
      try { await DeviceWeb.close({ id }); } catch { /* ignore */ }
      live.views.delete(id);
      throw error;
    }
  }
  activeId = 'main';
  // Refresh the session first so the cookies handed to the WebView are valid. A slow device must not stop us here:
  // if it fails, the page itself will show the login form and ensureLoggedIn() signs in.
  try { await conn.readStatusOnly(); } catch { /* continue with the cookies we have */ }
  const session = conn.webSession();
  await DeviceWeb.open({ id: 'main', url: `${session.baseUrl}${path}`, cookies: session.cookies, tlsPin: session.tlsPin || undefined, timeoutMs: openTimeout });
  try {
    await ensureLoggedIn(path, session);
    return await work();
  } finally { try { await DeviceWeb.close({ id: 'main' }); } catch { /* ignore */ } }
}

const mhzOf = (...texts: string[]): number | null => {
  for (const text of texts) { const m = /(?:^|\D)(2[3-9]\d\d|[3-6]\d{3}|7[01]\d\d)(?:\D|$)/.exec(text); if (m) return Number(m[1]); }
  return null;
};

/* ───────────── channel ───────────── */

interface ChannelPage { cur: string; ext: string; bw: string; country: string; opts: Array<{ v: string; t: string }>; }
// Ready = the page's own scripts filled the frequency list AND selected the configured one (global var chan_freq).
const READY_CHANNEL = `var s=document.getElementById('chan_freq');return {n:s?s.options.length:-1,rs:document.readyState,ok:!!s&&s.options.length>1&&typeof window.chan_freq!=='undefined'&&String(s.value)===String(window.chan_freq)};`;
const READ_CHANNEL = `var s=document.getElementById('chan_freq');var o=s.options[s.selectedIndex];var x=document.getElementById('extchannel_select');var w=document.getElementById('chanbw');var c=document.getElementById('country');return {cur:o?(o.value+'|'+o.text):'',ext:x?x.value:'',bw:w?w.value:'',country:c?c.value:'',opts:Array.prototype.map.call(s.options,function(x){return {v:x.value,t:x.text};})};`;

async function loadChannelPage(): Promise<ChannelPage> {
  const ready = await waitFor<{ n: number; rs: string; ok: boolean }>(READY_CHANNEL, (v) => !!v && v.ok && v.rs === 'complete', 60_000);
  if (!ready || !ready.ok) throw new Error('صفحة Wireless لم تعرض قائمة القنوات في الوقت المحدد (الجهاز بطيء أو الجلسة غير مقبولة).');
  const page = await evalJson<ChannelPage>(READ_CHANNEL);
  if (!page) throw new Error('تعذرت قراءة قائمة القنوات من صفحة Wireless.');
  return page;
}

/** The frequencies the device itself offers on its Wireless page (they depend on its country, channel width and extension) and the country code (511 = Licensed). */
export async function readChannelInfo(conn: RealConnection): Promise<{ channels: number[]; country: string }> {
  return withPage(conn, '/link.cgi', async () => {
    const page = await loadChannelPage();
    const channels = [...new Set(page.opts.map((option) => mhzOf(option.v, option.t)).filter((v): v is number => v !== null))].sort((x, y) => x - y);
    return { channels, country: page.country };
  });
}
export async function readChannelOptions(conn: RealConnection): Promise<number[]> {
  return (await readChannelInfo(conn)).channels;
}

/** The frequency the radio really runs (status.cgi), with retries because the web server is slow while it retunes. */
async function realFrequency(conn: RealConnection, attempts = 3): Promise<number | null> {
  for (let i = 0; i < attempts; i += 1) {
    try { const value = (await quickState(conn)).frequencyMHz; if (value !== null) return value; } catch { /* retry */ }
    await sleep(2000);
  }
  return null;
}
/** Waits until the radio really runs `mhz` (the page's own saved value is not proof). */
async function waitRealFrequency(conn: RealConnection, mhz: number, seconds: number): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    try { if ((await quickState(conn)).frequencyMHz === mhz) return true; } catch { /* the main is retuning */ }
    await sleep(1500);
  }
  return false;
}
async function waitPageReload(): Promise<boolean> {
  const reloaded = await waitFor<{ gone: boolean; rs: string }>(`return {gone:typeof window.__nl==='undefined',rs:document.readyState};`, (v) => !!v && v.gone && v.rs === 'complete', 60_000, 1500);
  return !!reloaded?.gone;
}

/**
 * Same as a person: pick the frequency on the Wireless page and press «Change». The REAL frequency (status.cgi) is then
 * checked; if «Change» only saved the setting (the radio did not retune) and the mode allows it, the page's own «Apply»
 * is pressed. A page that disagrees with the radio (an old unapplied change) is refused unless the request is to bring
 * the page back in line with the radio.
 */
export async function setChannelViaPage(conn: RealConnection, mhz: number): Promise<void> {
  await withPage(conn, '/link.cgi', async () => {
    const page = await loadChannelPage();
    const options = page.opts.map((option) => ({ value: option.v, mhz: mhzOf(option.v, option.t) }));
    const real = await realFrequency(conn);
    if (real === null) throw new Error('تعذر قراءة التردد الفعلي من العلبة الرئيسية؛ لن يُغيَّر شيء.');
    const shown = mhzOf(...page.cur.split('|'));
    if (shown === real && mhz === real) return; // already consistent and already on the requested channel: nothing to do
    const mode = webSettings.applyMode;
    if (shown !== real && mhz !== real && mode !== 'change') { // in «Change only» mode the page legitimately runs ahead of the radio
      throw new PendingConfig(`في صفحة Wireless تغيير معلّق لم يُطبَّق (الصفحة تعرض ${shown ?? '—'} MHz والراديو يعمل فعليًا على ${real} MHz). سأزامن الصفحة مع الراديو أولًا؛ أو افتح العلبة وتجاهل التغيير المعلّق.`);
    }
    const target = options.find((option) => option.mhz === mhz);
    if (!target) throw new ChannelNotAllowed(`القناة ${mhz} MHz ليست في قائمة قنوات الجهاز.`);
    // 1) choose the frequency exactly like a person (the page's own onchange handlers rebuild the extension channel etc.)
    const set = await evalJson<{ ok: boolean; why?: string; ext?: string; bw?: string }>(`var s=document.getElementById('chan_freq');var v=${JSON.stringify(target.value)};s.value=v;if(s.value!==v)return {ok:false,why:'value'};s.dispatchEvent(new Event('change',{bubbles:true}));if(window.jQuery){window.jQuery(s).trigger('change');}var x=document.getElementById('extchannel_select');var w=document.getElementById('chanbw');return {ok:true,ext:x?x.value:'',bw:w?w.value:''};`);
    if (!set?.ok) throw new Error(`تعذر ضبط القناة في صفحة Wireless (${set?.why ?? 'غير معروف'}).`);
    // 40 MHz needs a valid extension channel: if the page could not keep the same one (Upper/Lower) the channel is not usable, nothing is submitted
    if (set.bw === '40' && set.ext !== page.ext) throw new ChannelNotAllowed(`القناة ${mhz} MHz لا تدعم عرض 40 MHz بنفس القناة الممتدة (كانت «${page.ext || 'None'}» وصارت «${set.ext || 'None'}»).`);
    // 2) press «Change» (the real submit button, so the page's own validation and hidden fields run)
    const clicked = await evalJson<{ ok: boolean; why?: string }>(`var s=document.getElementById('chan_freq');var f=s.form;var b=f&&(f.querySelector('input[type=submit]')||f.querySelector('button[type=submit]'));if(!b)return {ok:false,why:'submit'};window.__nl=1;setTimeout(function(){b.click();},300);return {ok:true};`);
    if (!clicked?.ok) throw new Error(`لم أجد زر Change في صفحة Wireless (${clicked?.why ?? 'غير معروف'}).`);
    if (!(await waitPageReload())) throw new Error('لم يتأكد إرسال نموذج Wireless (لم تُعد الصفحة تحميل نفسها).');
    if (mhz === real) { // only the page was brought back in line with the radio: the radio must not have moved
      if ((await realFrequency(conn)) !== real) throw new Error('تغيّر التردد الفعلي أثناء مزامنة صفحة Wireless بشكل غير متوقع.');
      return;
    }
    // 3a) «Test»: the page's own button next to Apply. The device applies the change for ~30 s and then returns to the previous
    //     configuration by itself, so a crash of the phone or the app can never leave the radio on a test channel.
    if (mode === 'test') {
      const test = await evalJson<{ ok: boolean; labels?: string[] }>(`var b=document.getElementById('test_button');var els=Array.prototype.slice.call(document.querySelectorAll('input[type=button],input[type=submit],button,a'));function lab(e){return (e.value||e.textContent||'').replace(/\\s+/g,' ').trim();}if(!b||b.disabled)return {ok:false,labels:els.map(lab).filter(function(t){return t;}).slice(0,40)};setTimeout(function(){b.click();},200);return {ok:true};`);
      if (!test?.ok) throw new Error(`لم أجد زر Test في الصفحة بعد Change. الأزرار الظاهرة: ${(test?.labels ?? []).join(' | ') || '—'}.`);
      // The page reloads itself while the radio retunes: the radio, not the page, tells us when it is on the new channel.
      if (await waitRealFrequency(conn, mhz, webSettings.applyWaitSeconds)) return;
      throw new Error(`ضغطت Test لكن التردد الفعلي لم يصل إلى ${mhz} MHz خلال ${webSettings.applyWaitSeconds} ثانية.`);
    }
    // 3) was it really applied? The page's saved value is not proof: look at the radio
    if (mode === 'change') { await waitRealFrequency(conn, mhz, 8); return; } // carry on whatever happened; the caller reads the real frequency and reports it
    if (await waitRealFrequency(conn, mhz, webSettings.applyWaitSeconds)) return;
    if (mode === 'strict') {
      throw new Error(`بعد «Change» لم يتغير التردد الفعلي إلى ${mhz} MHz خلال ${webSettings.applyWaitSeconds} ثانية؛ يبدو أن Change يحفظ فقط في جهازك. اختر «Change ثم Apply» ثم أعد المحاولة. (التغيير محفوظ معلّقًا في صفحة Wireless.)`);
    }
    const apply = await evalJson<{ ok: boolean; labels?: string[] }>(`var a=document.getElementById('apply_button');var els=Array.prototype.slice.call(document.querySelectorAll('input[type=button],input[type=submit],button,a'));function lab(e){return (e.value||e.textContent||'').replace(/\\s+/g,' ').trim();}if(!a||a.disabled)return {ok:false,labels:els.map(lab).filter(function(t){return t;}).slice(0,40)};window.__nl=1;setTimeout(function(){a.click();},300);return {ok:true};`);
    if (!apply?.ok) throw new Error(`لم يتغير التردد الفعلي بعد Change ولم أجد زر Apply في الصفحة. الأزرار الظاهرة: ${(apply?.labels ?? []).join(' | ') || '—'}.`);
    await waitPageReload().catch(() => false);
    if (await waitRealFrequency(conn, mhz, webSettings.applyWaitSeconds)) return;
    throw new Error(`ضغطت Apply لكن التردد الفعلي لم يصل إلى ${mhz} MHz خلال ${webSettings.applyWaitSeconds} ثانية.`);
  });
}

/**
 * After a «Test» period: press the page's own «Discard» to return to the previous configuration NOW instead of waiting for
 * the countdown to end. Best effort: if the page is not usable, the device reverts by itself when the countdown finishes.
 */
export async function revertTestNow(conn: RealConnection): Promise<boolean> {
  if (!sessionState || sessionState.conn !== conn || !sessionState.views.has('link')) return false;
  const previous = activeId;
  activeId = 'link';
  try {
    const result = await evalJson<{ ok: boolean }>(`var d=document.getElementById('discard_button');if(!d||d.disabled)return {ok:false};window.__nl=1;setTimeout(function(){d.click();},100);return {ok:true};`);
    return !!result?.ok;
  } catch { return false; } finally { activeId = previous; }
}

/* ───────────── speed test ───────────── */

const num = (text?: string | null) => (text ? text.replace(',', '') : null);

export interface SpeedHooks {
  /** Max time to wait for the tool's result (default: the «مهلة اختبار الأداة» field). */
  timeoutMs?: number;
  onProgress?: (message: string) => void;
  shouldStop?: () => boolean;
  /** Password check only: return as soon as the «Running» box appears (the device shows it only after it accepted the login). */
  quick?: boolean;
}

// Element ids of the device's Speed Test page (verified on a saved copy of the page): results rx_results / tx_results /
// total_results, the message span `results` (errors), the "Running. Please wait..." box `loader`, the button `runtest`.
const SPEED_STATE = `function t(id){var e=document.getElementById(id);return e?(e.textContent||'').trim():'';}var l=document.getElementById('loader');var running=!!l&&window.getComputedStyle(l).display!=='none';var b=document.getElementById('runtest');return {rx:t('rx_results'),tx:t('tx_results'),total:t('total_results'),msg:t('results'),running:running,dis:!!(b&&b.disabled)};`;
interface SpeedState { rx: string; tx: string; total: string; msg: string; running: boolean; dis: boolean; }
const numberOf = (text: string) => { const m = /([\d.,]+)\s*([A-Za-z]+)?/.exec(text); return m && /\d/.test(m[1]) ? `${num(m[1])} ${m[2] ?? ''}`.trim() : null; };

/** Runs the main node's «Network Speed Test» toward a unit and returns exactly what the tool displays. */
export async function runSpeedViaPage(conn: RealConnection, target: SpeedTarget, hooks: SpeedHooks = {}): Promise<SpeedResult> {
  const timeoutMs = hooks.timeoutMs ?? webSettings.toolTimeoutMs;
  const verifySec = Math.min(60, Math.max(5, Math.round(webSettings.verifySeconds)));
  return withPage(conn, '/sptest.cgi', async () => {
    hooks.onProgress?.('فتح صفحة Speed Test في العلبة الرئيسية…');
    const ready = await waitFor<{ ok: boolean }>(`return {ok:!!document.getElementById('runtest')&&!!document.getElementById('dst_addr_input')&&!!document.getElementById('rx_results')&&document.readyState==='complete'};`, (v) => !!v?.ok, 60_000);
    if (!ready?.ok) throw new SpeedTestError('other', 'صفحة Speed Test لم تُحمَّل في الوقت المحدد.');
    const seconds = Math.min(99, Math.max(5, Math.round(webSettings.speedSeconds)));
    const filled = await evalJson<{ ok: boolean }>(`function setv(id,v){var e=document.getElementById(id);if(!e)return false;e.removeAttribute('disabled');e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;}var sel=document.getElementById('dst_addr_select');if(sel){var man=Array.prototype.filter.call(sel.options,function(o){return /manual/i.test(o.text)||/manual/i.test(o.value);})[0];if(man&&sel.value!==man.value){sel.value=man.value;sel.dispatchEvent(new Event('change',{bubbles:true}));if(window.jQuery)window.jQuery(sel).trigger('change');}}var ok=setv('dst_addr_input',${JSON.stringify(target.ip)})&&setv('auth_user',${JSON.stringify(target.username)})&&setv('auth_password',${JSON.stringify(target.password)})&&setv('launcher_port',${JSON.stringify(target.port)});var rm=document.getElementById('results');if(rm)rm.textContent='';var adv=document.getElementById('show_adv');if(adv&&!adv.checked){adv.click();}setv('time_limit',${JSON.stringify(String(seconds))});return {ok:ok};`);
    if (!filled?.ok) throw new SpeedTestError('other', 'تعذر تعبئة حقول أداة Speed Test.');
    const before = await evalJson<SpeedState>(SPEED_STATE);
    const baseline = `${before?.rx}|${before?.tx}|${before?.total}`;
    await evalJson(`setTimeout(function(){document.getElementById('runtest').click();},300);return 1;`);

    const started = Date.now();
    let sawRunning = false;
    let previous = '';
    let stable = 0;
    while (Date.now() - started < timeoutMs) {
      if (hooks.shouldStop?.()) throw new SpeedTestError('stopped', 'أوقفت الفحص.');
      await sleep(1500);
      const elapsed = Math.round((Date.now() - started) / 1000);
      let state: SpeedState | null = null;
      try { state = await evalJson<SpeedState>(SPEED_STATE); } catch { continue; }
      if (!state) continue;
      const busyNow = state.running || state.dis; // while a test runs the page shows the loader AND disables every field and the button
      if (busyNow) sawRunning = true;
      hooks.onProgress?.(busyNow ? `الأداة تقيس السرعة… ${elapsed} ث (الحد الأقصى ${Math.round(timeoutMs / 1000)} ث)` : `بانتظار الأداة… ${elapsed} ث`);

      if (state.msg && /error|invalid|fail|unreach|refus|time ?out|credential|password|login/i.test(state.msg)) {
        const message = state.msg.replace(/^Error:?[<:\s]*/i, '').trim();
        if (/credential|password|user ?name|authentic|login/i.test(message)) throw new SpeedTestError('credentials', 'اليوزر أو الباسورد خطأ (رفضتهما الأداة).');
        if (/unreach|time ?out|timed out|connect|route|refused|no response|not respond/i.test(message)) throw new SpeedTestError('unreachable', `تعذر الوصول إلى العلبة: ${message}`);
        throw new SpeedTestError('other', `خطأ من الأداة: ${message}`);
      }
      const rx = numberOf(state.rx); const tx = numberOf(state.tx); const total = numberOf(state.total);
      const key = `${state.rx}|${state.tx}|${state.total}`;
      const hasNumbers = !!rx && !!tx && !!total;
      const changed = hasNumbers && key !== baseline;
      // Phase 1: the device checks the login for a few seconds. Right password → the «Running» box appears (and the fields lock).
      // Wrong password → an error message appears and the box NEVER appears.
      if (sawRunning && hooks.quick) return { values: [] }; // box seen = login accepted; the caller only wanted that
      if (!sawRunning && !changed && elapsed >= verifySec) {
        throw new SpeedTestError('credentials', `لم يظهر صندوق «Running» ولا نتيجة خلال ${verifySec} ثانية، فالأداة لم تقبل اليوزر/الباسورد (الصندوق لا يظهر إلا بعد قبولهما). إن كان الجهاز بطيئًا فزد «مهلة التحقق من الباسورد».`);
      }
      // Phase 2: the test runs; the numbers shown meanwhile are interim, the final ones come when the box disappears.
      stable = key === previous ? stable + 1 : 0;
      previous = key;
      const finished = sawRunning ? !busyNow && changed : changed && stable >= 3 && elapsed >= 20;
      if (finished) return { values: [{ label: 'RX', value: rx! }, { label: 'TX', value: tx! }, { label: 'Total', value: total! }] };
    }
    throw new SpeedTestError('timeout', `انتهت مهلة الأداة (${Math.round(timeoutMs / 1000)} ثانية) دون نتيجة. زد «مهلة اختبار الأداة» إن كان الاختبار يحتاج وقتًا أطول.`);
  });
}

/** IP addresses the main node itself lists in its Speed Test «Select Destination IP» menu. */
export async function readToolIps(conn: RealConnection): Promise<string[]> {
  return withPage(conn, '/sptest.cgi', async () => {
    const list = await waitFor<{ ips: string[] }>(`var s=document.getElementById('dst_addr_select');var ips=s?Array.prototype.map.call(s.options,function(o){return o.text;}).filter(function(t){return /^\\d+\\.\\d+\\.\\d+\\.\\d+$/.test(t);}):[];return {ips:ips};`, (v) => !!v && v.ips.length > 0, 20_000, 1500);
    return list?.ips ?? [];
  });
}

/**
 * Password check through the tool: numbers back = the unit accepted the login; "credentials invalid" = wrong password.
 * The other web port is tried only when the tool says it could not reach the unit; a hang (timeout) or a stop never retries.
 */
export async function verifyViaTool(conn: RealConnection, target: SpeedTarget, hooks: SpeedHooks = {}): Promise<{ auth: 'ok' | 'bad' | 'error'; message: string; speed?: SpeedResult; port: string }> {
  const first = target.port || '80';
  const ports = [first, first === '80' ? '443' : '80'];
  let last = 'تعذر الفحص.';
  for (const port of ports) {
    try {
      hooks.onProgress?.(`أداة Speed Test ← المنفذ ${port}…`);
      const speed = await runSpeedViaPage(conn, { ...target, port }, hooks);
      return { auth: 'ok', message: speed.values.length ? `نجح اختبار الأداة على المنفذ ${port} (اليوزر والباسورد مقبولان).` : `تم التحقق: ظهر صندوق «Running» على المنفذ ${port}، أي أن الأداة قبلت اليوزر والباسورد.`, speed: speed.values.length ? speed : undefined, port };
    } catch (error) {
      if (error instanceof SpeedTestError) {
        if (error.kind === 'credentials') return { auth: 'bad', message: error.message, port };
        if (error.kind === 'timeout' || error.kind === 'stopped') return { auth: 'error', message: error.message, port };
        last = error.message;
        continue; // unreachable/other: try the other web port
      }
      return { auth: 'error', message: error instanceof Error ? error.message : String(error), port };
    }
  }
  return { auth: 'error', message: last, port: target.port };
}

/* ───────────── full capture (for support) ───────────── */

const SNAPSHOT_SCRIPT = `var out={title:document.title,href:location.pathname,forms:[],text:(document.body?document.body.innerText:'').replace(/\\s+/g,' ').slice(0,4000)};var SECRET=/pass|pwd|psk|secret|key|token|community|ssid|essid|user|serial|hostname|devname|latitude|longitude/i;function el(e){var t=e.tagName.toLowerCase();var o={tag:t,type:e.type||'',name:e.name||'',id:e.id||'',dis:!!e.disabled};if(t==='select'){o.selectedIndex=e.selectedIndex;o.value=e.value;o.options=Array.prototype.map.call(e.options,function(x){return [x.value,x.text,x.selected?1:0];}).slice(0,400);}else if(e.type==='checkbox'||e.type==='radio'){o.checked=!!e.checked;o.value=e.value;}else{o.value=(SECRET.test((e.name||'')+' '+(e.id||''))||e.type==='password')?'***':String(e.value).slice(0,120);}return o;}Array.prototype.forEach.call(document.forms,function(f){out.forms.push({id:f.id,name:f.name,action:f.getAttribute('action'),method:f.method,enctype:f.enctype,els:Array.prototype.map.call(f.elements,el)});});out.loose=Array.prototype.map.call(document.querySelectorAll('input,select,textarea,button'),function(e){return e.form?null:el(e);}).filter(Boolean);out.buttons=Array.prototype.map.call(document.querySelectorAll('input[type=button],input[type=submit],button'),function(b){return (b.value||b.textContent||'').trim().slice(0,40)+'#'+(b.id||'');});return out;`;

/** The page as the browser really shows it after its own JavaScript ran: every field, its state and every select's options. */
export async function snapshotPage(conn: RealConnection, path: string): Promise<unknown> {
  return withPage(conn, path, async () => {
    await waitFor<{ rs: string }>(`return {rs:document.readyState};`, (v) => v?.rs === 'complete', 60_000);
    await sleep(2500); // let the page's own scripts fill selects and checkboxes
    return evalJson<unknown>(SNAPSHOT_SCRIPT);
  });
}

export async function saveTextFile(name: string, text: string): Promise<{ path: string; bytes: number }> {
  return DeviceWeb.saveText({ name, text });
}

/* ───────────── one signed-in WebView for many reads ───────────── */

export interface PageSession {
  /** Same-origin GET using the page's own session (synchronous XHR). Never opens state-changing pages. */
  get(path: string): Promise<{ status: number; text: string; type: string }>;
  /** Navigate to a page and return its live field snapshot (after the page's own JavaScript ran). */
  snapshot(path: string): Promise<unknown>;
}
const SAFE_PATH = /^\/[A-Za-z0-9_\-./]*(\?[A-Za-z0-9_=&.\-]*)?$/;
const UNSAFE_PAGE = /airview|survey|align|discover|apply|discard|reboot|reset|restart|upgrade|firmware|logout|kick|default|cfg|backup|delete|remove/i;

export async function withWebSession<T>(conn: RealConnection, work: (session: PageSession) => Promise<T>, capChars = 450_000): Promise<T> {
  if (!deviceWebAvailable()) throw new Error('هذه الميزة تعمل داخل تطبيق أندرويد فقط.');
  const session = conn.webSession();
  activeId = 'main';
  await DeviceWeb.open({ id: 'main', url: `${session.baseUrl}/index.cgi`, cookies: session.cookies, tlsPin: session.tlsPin || undefined, timeoutMs: Math.max(60_000, webSettings.deviceTimeoutMs * 2) });
  try {
    await ensureLoggedIn('/index.cgi', session);
    return await work({
      async get(path) {
        if (!SAFE_PATH.test(path) || UNSAFE_PAGE.test(path.split('?')[0])) throw new Error(`مسار غير مسموح: ${path}`);
        const result = await evalJson<{ status: number; text: string; type: string }>(`var x=new XMLHttpRequest();try{x.open('GET',${JSON.stringify(path)},false);x.send(null);}catch(e){return {status:-1,type:'',text:String(e)};}return {status:x.status,type:x.getResponseHeader('Content-Type')||'',text:(x.responseText||'').slice(0,${capChars})};`);
        if (!result) throw new Error(`لم يرد الجهاز على ${path}.`);
        return result;
      },
      async snapshot(path) {
        if (!SAFE_PATH.test(path) || UNSAFE_PAGE.test(path.split('?')[0])) throw new Error(`مسار غير مسموح: ${path}`);
        await evalJson(`window.__nl=1;setTimeout(function(){location.href=${JSON.stringify(path)};},50);return 1;`);
        await sleep(1500);
        await waitFor<{ gone: boolean; rs: string }>(`return {gone:typeof window.__nl==='undefined',rs:document.readyState};`, (v) => !!v && v.gone && v.rs === 'complete', 60_000, 1000);
        await sleep(2500); // the page's own scripts fill selects and checkboxes
        return evalJson<unknown>(SNAPSHOT_SCRIPT);
      },
    });
  } finally { try { await DeviceWeb.close({ id: 'main' }); } catch { /* ignore */ } }
}
