import { useEffect, useState } from 'react';
import Connect from './pages/Connect';
import RealDashboard from './pages/RealDashboard';
import { applyNetworkTimeouts, RealConnection } from './services/real';
import { readTimeouts } from './services/settings';

function NanoLinkMark({ className = '' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 96 96" role="img" aria-label="شعار NanoLink" fill="none">
      <circle cx="48" cy="48" r="31" stroke="currentColor" strokeWidth="3" />
      <path d="M26 49h44" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      <path d="M35 49l13-13 13 13-13 13-13-13Z" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M48 18v8M48 70v8M18 48h8M70 48h8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <circle cx="48" cy="12" r="3" fill="currentColor" />
      <circle cx="48" cy="84" r="3" fill="currentColor" />
      <circle cx="12" cy="48" r="3" fill="currentColor" />
      <circle cx="84" cy="48" r="3" fill="currentColor" />
      <path d="M31 24a34 34 0 0 0-10 10M65 24a34 34 0 0 1 10 10M31 72a34 34 0 0 1-10-10M65 72a34 34 0 0 0 10-10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" opacity=".55" />
    </svg>
  );
}

function IntroScreen() {
  return (
    <main className="intro-screen" aria-label="NanoLink">
      <div className="intro-content">
        <div className="intro-mark-wrap"><NanoLinkMark className="intro-mark" /></div>
        <div className="intro-wordmark" dir="ltr">NanoLink</div>
        <p className="intro-tagline" dir="rtl">افحص قنوات العلب</p>
        <div className="intro-loader" aria-hidden="true"><span /><span /><span /></div>
      </div>
      <div className="intro-footer" dir="ltr">WIRELESS LINK ANALYZER</div>
    </main>
  );
}

export default function App() {
  const [connection, setConnection] = useState<RealConnection | null>(null);
  const [showIntro, setShowIntro] = useState(true);

  useEffect(() => {
    void applyNetworkTimeouts(readTimeouts().deviceSec); // Units can respond slowly; apply the saved timeout before the first login.
    const timer = window.setTimeout(() => setShowIntro(false), 3100);
    return () => window.clearTimeout(timer);
  }, []);

  if (showIntro) return <IntroScreen />;
  if (!connection) return <Connect onConnected={setConnection} />;
  return <RealDashboard connection={connection} onDisconnect={() => setConnection(null)} />;
}
