'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { api, setCsrf, type Me } from '@/lib/api';
import { QrCode } from '@/lib/devices';
import { Logo } from '@/lib/logo';
import { clearOfflineData } from '@/lib/offline';
import { afterLogin } from '@/lib/session';
import { loginWithPasskey, passkeysSupported } from '@/lib/passkeys';

type TwoFactor = { id: string; channel: 'telegram' | 'email'; hint: string };

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Второй шаг: код из Telegram или с почты
  const [tf, setTf] = useState<TwoFactor | null>(null);
  const [code, setCode] = useState('');
  const [remember, setRemember] = useState(true);
  const [info, setInfo] = useState('');

  const enter = (u: Me) => { setCsrf(u.csrfToken); router.replace(u.mustChangePassword ? '/change-password' : afterLogin()); };
  const [qr, setQr] = useState(false);
  // вход по отпечатку / Face ID / Windows Hello — если устройство умеет (проверяем после загрузки, не на сервере)
  const [pk, setPk] = useState(false);
  useEffect(() => { setPk(passkeysSupported()); }, []);
  async function passkey() {
    setBusy(true); setError(''); setInfo('');
    try { enter(await loginWithPasskey<Me>()); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  // на странице входа сохранённых для просмотра без интернета данных прошлого сотрудника не остаётся
  useEffect(() => { clearOfflineData(); }, []);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(''); setInfo('');
    try {
      if (tf) { const r = await api<{ user: Me }>('POST', '/auth/login/code', { challengeId: tf.id, code: code.replace(/\D/g, ''), remember }); enter(r.user); return; }
      const r = await api<{ user?: Me; twoFactor?: TwoFactor }>('POST', '/auth/login', { email, password });
      if (r.twoFactor) { setTf(r.twoFactor); setCode(''); return; }
      enter(r.user!);
    } catch (err) {
      const m = (err as Error).message;
      setError(m);
      if (tf && /устарел|закончились/i.test(m)) { setTf(null); setCode(''); }
    } finally { setBusy(false); }
  }

  async function resend() {
    if (!tf) return;
    setBusy(true); setError(''); setInfo('');
    try { const r = await api<{ twoFactor: TwoFactor }>('POST', '/auth/login/resend', { challengeId: tf.id }); setTf(r.twoFactor); setInfo(`Новый код отправлен: ${r.twoFactor.hint}`); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }

  return (
    <main className="min-h-screen flex flex-col items-center justify-center p-4" style={{ background: 'radial-gradient(900px 480px at 50% -10%, var(--accent-soft), transparent 70%), var(--bg)' }}>
      {qr ? <QrLogin onEnter={enter} onBack={() => setQr(false)} /> : (
      <form onSubmit={submit} className="panel w-full max-w-sm p-7 space-y-5" style={{ boxShadow: 'var(--shadow-md)' }}>
        <div className="flex items-center gap-3">
          <Logo slot size="clamp(44px, 9vmin, 64px)" variant="intro" />
          <div>
            <h1 className="text-lg font-semibold">Procurement Finance</h1>
            <p className="muted text-sm">Вход в систему</p>
          </div>
        </div>
        {tf ? (<>
          <p className="text-sm">🔐 Код для входа отправлен: <b>{tf.hint}</b>. Введите 6 цифр из сообщения.</p>
          <label className="block space-y-1.5"><span className="muted text-xs font-medium">Код из {tf.channel === 'telegram' ? 'Telegram' : 'письма'}</span>
            <input className="input w-full text-center" style={{ fontSize: 22, letterSpacing: 8 }} inputMode="numeric" autoComplete="one-time-code" maxLength={7} required autoFocus
              value={code} onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))} aria-label="Код для входа" /></label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Запомнить это устройство на 30 дней</label>
        </>) : (<>
        <label className="block space-y-1.5"><span className="muted text-xs font-medium">Email</span>
          <input className="input w-full" type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label className="block space-y-1.5"><span className="muted text-xs font-medium">Пароль</span>
          <input className="input w-full" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        </>)}
        {error && <p role="alert" className="b-err text-sm">{error}</p>}
        {info && <p role="status" className="b-ok text-sm">{info}</p>}
        <button className="btn btn-primary w-full" style={{ padding: '10px 14px' }} disabled={busy || (!!tf && code.length !== 6)}>{busy ? 'Вход…' : tf ? 'Подтвердить' : 'Войти'}</button>
        {tf && <div className="flex justify-between text-sm">
          <button type="button" className="underline muted" disabled={busy} onClick={resend}>Отправить код ещё раз</button>
          <button type="button" className="underline muted" onClick={() => { setTf(null); setCode(''); setError(''); setInfo(''); }}>← Другой пользователь</button>
        </div>}
        {!tf && pk && <button type="button" className="btn w-full" disabled={busy} onClick={passkey}>👆 Вход по отпечатку или Face ID</button>}
        {!tf && <button type="button" className="btn w-full" onClick={() => setQr(true)}>📱 Вход по QR-коду с телефона</button>}
      </form>)}
      <a className="text-sm muted underline mt-4" href="/install">Установить приложение: Android, iPhone, Windows, Linux</a>
    </main>
  );
}

/**
 * Вход на компьютере без пароля: QR-код сканируется телефоном, где сотрудник уже вошёл, и там нажимается «Разрешить вход».
 * Код действует 3 минуты и обновляется сам; компьютер проверяет каждые 2 секунды.
 */
function QrLogin({ onEnter, onBack }: { onEnter: (u: Me) => void; onBack: () => void }) {
  const [link, setLink] = useState<{ id: string; secret: string } | null>(null);
  const [state, setState] = useState<'wait' | 'denied' | 'error'>('wait');
  const [error, setError] = useState('');
  const [round, setRound] = useState(0);
  useEffect(() => {
    let alive = true;
    setLink(null); setState('wait'); setError('');
    api<{ id: string; secret: string }>('POST', '/devices/qr-login').then((r) => { if (alive) setLink(r); }).catch((e) => { if (alive) { setState('error'); setError((e as Error).message); } });
    return () => { alive = false; };
  }, [round]);
  useEffect(() => {
    if (!link || state !== 'wait') return;
    let refreshes = 0;
    const t = setInterval(async () => {
      try {
        const r = await api<{ status: 'pending' | 'approved' | 'denied' | 'expired'; user?: Me }>('POST', '/devices/qr-login/poll', link);
        if (r.status === 'approved' && r.user) { clearInterval(t); onEnter(r.user); }
        else if (r.status === 'denied') { clearInterval(t); setState('denied'); }
        else if (r.status === 'expired') { clearInterval(t); if (refreshes++ < 5 && !document.hidden) setRound((x) => x + 1); else setState('error'); }
      } catch { /* нет связи — следующая попытка */ }
    }, 2000);
    return () => clearInterval(t);
  }, [link, state]); // eslint-disable-line react-hooks/exhaustive-deps
  const value = link ? `${location.origin}/link#${link.id}.${link.secret}` : '';
  return (
    <section className="panel w-full max-w-sm p-7 space-y-4" style={{ boxShadow: 'var(--shadow-md)' }} aria-label="Вход по QR-коду">
      <h1 className="text-lg font-semibold">Вход по QR-коду</h1>
      <div className="grid place-items-center">{link && state === 'wait' ? <QrCode value={value} label="QR-код для входа" /> : <div className="qr-box grid place-items-center muted text-sm" style={{ width: 220, height: 220 }}>{state === 'wait' ? 'Готовлю QR-код…' : '—'}</div>}</div>
      {state === 'wait' && <ol className="text-sm space-y-1 list-decimal pl-5">
        <li>Откройте Procurement Finance на телефоне, где вы уже вошли: меню профиля → <b>«Сканировать QR-код»</b>. Можно и обычной камерой телефона.</li>
        <li>Наведите на этот QR-код и нажмите <b>«Разрешить вход»</b> — компьютер войдёт сам.</li>
      </ol>}
      {state === 'denied' && <p className="b-warn" role="alert">Вход отклонён на телефоне.</p>}
      {state === 'error' && <p className="b-err" role="alert">{error || 'QR-код устарел.'}</p>}
      {state !== 'wait' && <button type="button" className="btn btn-primary w-full" onClick={() => setRound((x) => x + 1)}>Новый QR-код</button>}
      <button type="button" className="underline muted text-sm" onClick={onBack}>← Войти по паролю</button>
    </section>
  );
}
