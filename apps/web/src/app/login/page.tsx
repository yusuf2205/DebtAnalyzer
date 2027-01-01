'use client';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, setCsrf, type Me } from '@/lib/api';
import { Logo } from '@/lib/logo';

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

  const enter = (u: Me) => { setCsrf(u.csrfToken); router.replace(u.mustChangePassword ? '/change-password' : '/dashboard'); };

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
      </form>
      <a className="text-sm muted underline mt-4" href="/install">Установить приложение: Android, iPhone, Windows, Linux</a>
    </main>
  );
}
