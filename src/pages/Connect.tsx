import { FormEvent, useState } from 'react';
import { Btn, Card, Field, inp } from '../components/ui';
import { applyNetworkTimeouts, CertificateInfo, connectReal, ConnectInput, DeviceProtocol, probeDeviceCertificate, RealConnection } from '../services/real';
import { formatFingerprint, getPin, savePin } from '../services/pins';
import { clampSec, DEFAULT_TIMEOUTS, readTimeouts, writeTimeouts } from '../services/settings';

interface PendingCertificate { input: ConnectInput; info: CertificateInfo; previous: string; }

const supportMessage = encodeURIComponent('اريد ان استفسر عن تطبيق NanoLink');
const supportContacts = [
  { number: '779308631', international: '967779308631' },
  { number: '711082662', international: '967711082662' },
];

export default function Connect({ onConnected }: { onConnected: (connection: RealConnection) => void }) {
  const [ip, setIp] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [protocol, setProtocol] = useState<DeviceProtocol>('https');
  const [port, setPort] = useState('443');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<PendingCertificate | null>(null);

  async function finishConnection(input: ConnectInput, tlsPin = '') {
    const connection = await connectReal(input, tlsPin);
    // The fingerprint is remembered only after a successful login, so a wrong password never "approves" a device.
    if (tlsPin) savePin(input.ip, input.port, tlsPin);
    setPassword('');
    setPending(null);
    onConnected(connection);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const input: ConnectInput = { ip: ip.trim(), username: username.trim(), password, protocol, port };
    try {
      if (protocol === 'https') {
        const info = await probeDeviceCertificate(input);
        const saved = getPin(input.ip, input.port);
        if (saved === info.sha256.toUpperCase()) await finishConnection(input, info.sha256);
        else setPending({ input, info, previous: saved });
      } else {
        await finishConnection(input);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'تعذر الاتصال. تحقق من بيانات الجهاز والشبكة.');
    } finally {
      setBusy(false);
    }
  }

  async function approveCertificate() {
    if (!pending || busy) return;
    setBusy(true);
    setError('');
    try { await finishConnection(pending.input, pending.info.sha256); }
    catch (reason) {
      setPending(null);
      setError(reason instanceof Error ? reason.message : 'تعذر الاتصال. تحقق من بيانات الجهاز والشبكة.');
    } finally { setBusy(false); }
  }

  if (pending) {
    const changed = pending.previous !== '';
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-950 p-4" dir="rtl">
        <section className="w-full max-w-md space-y-4">
          <div className="text-center">
            <div className="text-2xl font-bold text-blue-400" dir="ltr">NanoLink</div>
            <h1 className="mt-2 text-xl font-bold">{changed ? 'تغيّرت شهادة العلبة' : 'تأكيد شهادة العلبة'}</h1>
          </div>
          <Card className="space-y-3">
            <p className={`rounded-lg p-3 text-sm ${changed ? 'bg-red-500/10 text-red-200' : 'bg-amber-500/10 text-amber-200'}`}>
              {changed
                ? 'الشهادة التي تعرضها العلبة الآن تختلف عن الشهادة التي وافقت عليها سابقًا. قد يكون السبب إعادة ضبط الجهاز أو تحديث نظامه، وقد يكون جهازًا آخر يتظاهر بأنه العلبة. لم تُرسل أي بيانات دخول بعد.'
                : 'العلبة تستخدم شهادة ذاتية التوقيع لا يمكن التحقق منها عبر جهة شهادات. قارن البصمة أدناه مع الظاهرة في واجهة الجهاز إن أمكن، ثم وافق. لم تُرسل أي بيانات دخول بعد.'}
            </p>
            <div>
              <div className="text-xs text-slate-400">بصمة SHA-256 للشهادة الحالية</div>
              <div dir="ltr" className="mt-1 break-all rounded-lg bg-slate-900 p-2 font-mono text-xs">{formatFingerprint(pending.info.sha256)}</div>
            </div>
            {changed && <div>
              <div className="text-xs text-slate-400">البصمة التي وافقت عليها سابقًا</div>
              <div dir="ltr" className="mt-1 break-all rounded-lg bg-slate-900 p-2 font-mono text-xs text-slate-300">{formatFingerprint(pending.previous)}</div>
            </div>}
            <dl className="space-y-1 text-xs text-slate-300">
              <div className="flex gap-2"><dt className="text-slate-400">الموضوع:</dt><dd dir="ltr" className="break-all">{pending.info.subject}</dd></div>
              <div className="flex gap-2"><dt className="text-slate-400">الجهة المصدِرة:</dt><dd dir="ltr" className="break-all">{pending.info.issuer}</dd></div>
              <div className="flex gap-2"><dt className="text-slate-400">صالحة حتى:</dt><dd dir="ltr">{pending.info.validUntil}</dd></div>
            </dl>
            <div className="flex flex-wrap gap-2">
              <Btn kind={changed ? 'red' : 'pri'} onClick={approveCertificate} disabled={busy}>{busy ? 'جارٍ تسجيل الدخول...' : changed ? 'أثق بالشهادة الجديدة وأتابع' : 'أثق بهذه الشهادة وأتابع'}</Btn>
              <Btn kind="sec" onClick={() => setPending(null)} disabled={busy}>إلغاء</Btn>
            </div>
          </Card>
        </section>
      </main>
    );
  }

  return (
    <main className="connect-page" dir="rtl">
      <section className="connect-shell">
        <header className="connect-heading">
          <div className="brand-lockup">
            <div className="brand-symbol" aria-hidden="true">
              <svg viewBox="0 0 96 96" fill="none">
                <circle cx="48" cy="48" r="31" stroke="currentColor" strokeWidth="3" />
                <path d="M26 49h44M35 49l13-13 13 13-13 13-13-13Z" stroke="currentColor" strokeWidth="2.7" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M48 18v8M48 70v8M18 48h8M70 48h8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                <circle cx="48" cy="12" r="3" fill="currentColor" /><circle cx="48" cy="84" r="3" fill="currentColor" />
                <circle cx="12" cy="48" r="3" fill="currentColor" /><circle cx="84" cy="48" r="3" fill="currentColor" />
                <path d="M31 24a34 34 0 0 0-10 10M65 24a34 34 0 0 1 10 10M31 72a34 34 0 0 1-10-10M65 72a34 34 0 0 0 10-10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" opacity=".55" />
              </svg>
            </div>
            <div className="brand-copy">
              <div className="brand-name" dir="ltr">NanoLink</div>
              <span className="brand-kicker">فحص وإدارة أجهزة الشبكة</span>
            </div>
          </div>
          <h1>الاتصال بعلبة الشبكة</h1>
          <p>أدخل بيانات العلبة التي تملك صلاحية إدارتها. سيقرأ التطبيق معلوماتها بعد نجاح المصادقة.</p>
        </header>

        <Card className="connect-card">
          <form className="connect-form" onSubmit={submit}>
            <Field label="عنوان IP للعلبة">
              <input autoFocus required inputMode="decimal" autoComplete="off" className={inp} dir="ltr" placeholder="192.168.1.20" value={ip} onChange={(event) => setIp(event.target.value)} />
            </Field>

            <div className="form-row">
              <Field label="اسم المستخدم">
                <input required autoComplete="username" className={inp} dir="ltr" placeholder="اسم المستخدم" value={username} onChange={(event) => setUsername(event.target.value)} />
              </Field>
              <Field label="كلمة المرور">
                <input required type="password" autoComplete="current-password" className={inp} dir="ltr" placeholder="كلمة المرور" value={password} onChange={(event) => setPassword(event.target.value)} />
              </Field>
            </div>

            <div className="form-row">
              <Field label="البروتوكول">
                <select className={inp} value={protocol} onChange={(event) => { const value = event.target.value as DeviceProtocol; setProtocol(value); setPort(value === 'https' ? '443' : '80'); }}>
                  <option value="https">HTTPS — مشفر</option>
                  <option value="http">HTTP — غير مشفر</option>
                </select>
              </Field>
              <Field label="المنفذ">
                <input required inputMode="numeric" className={inp} dir="ltr" value={port} onChange={(event) => setPort(event.target.value)} />
              </Field>
            </div>

            <Field label="مهلة انتظار رد الجهاز (ثوانٍ)">
              <input inputMode="numeric" className={inp} dir="ltr" defaultValue={readTimeouts().deviceSec} onBlur={(event) => { const value = clampSec(event.target.value, 5, 120, DEFAULT_TIMEOUTS.deviceSec); event.target.value = String(value); writeTimeouts({ ...readTimeouts(), deviceSec: value }); void applyNetworkTimeouts(value); }} />
            </Field>

            <button type="button" className="advanced-toggle" aria-expanded={showAdvanced} onClick={() => setShowAdvanced((value) => !value)}>
              <span className="advanced-chevron" aria-hidden="true">{showAdvanced ? '−' : '+'}</span>
              {showAdvanced ? 'إخفاء الإعدادات المتقدمة' : 'إظهار الإعدادات المتقدمة'}
            </button>
            {showAdvanced && <div className="advanced-note">
              <strong>معلومات الاتصال الآمن</strong>
              <p>عند الاتصال عبر HTTPS، يعرض التطبيق بصمة شهادة العلبة لأول مرة للتحقق منها، ثم يتأكد من مطابقتها في الاتصالات التالية.</p>
              {protocol === 'http' && <p className="http-warning">تنبيه: HTTP يرسل بيانات الدخول دون تشفير. استخدمه فقط على شبكة موثوقة، وفضّل HTTPS متى أمكن.</p>}
            </div>}

            {error && <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">{error}</div>}
            <Btn disabled={busy}>{busy ? 'جارٍ التحقق من الجهاز...' : 'دخول للفحص'}</Btn>
          </form>
        </Card>

        <section className="support-card" aria-label="التواصل مع الدعم">
          <div className="support-heading">
            <span className="support-icon" aria-hidden="true">؟</span>
            <div><h2>تواصل مع الدعم</h2><p>اضغط على الرقم لبدء محادثة واتساب</p></div>
          </div>
          <div className="support-numbers">
            {supportContacts.map(({ number, international }) => (
              <a key={number} className="support-number" dir="ltr" href={`https://wa.me/${international}?text=${supportMessage}`} target="_blank" rel="noreferrer">
                <span className="whatsapp-icon" aria-hidden="true">◉</span>{number}<span className="support-arrow" aria-hidden="true">↗</span>
              </a>
            ))}
          </div>
        </section>

        <p className="privacy-note">كلمة المرور لا تُرسل إلى خدمة خارجية ولا تُحفظ في التخزين الدائم. شهادة العلبة ذاتية التوقيع؛ يعرض التطبيق بصمتها لتوافق عليها عند أول اتصال، ثم يتحقق من تطابقها في كل اتصال لاحق.</p>
      </section>
    </main>
  );
}
