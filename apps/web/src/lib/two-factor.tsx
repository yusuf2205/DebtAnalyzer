'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { useSession } from '@/lib/session';

type State = { mode: 'off' | 'telegram' | 'email'; required: boolean; channels: { telegram: boolean; email: boolean }; email: string; devices: { id: string; userAgent: string | null; createdAt: string; lastUsedAt: string | null; expiresAt: string }[] };
type Policy = { required: string[]; roles: { key: string; label: string }[]; email: boolean };
const dt = (s: string) => new Date(s).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
const device = (ua: string | null) => !ua ? 'Неизвестное устройство' : /iPhone|iPad/.test(ua) ? 'iPhone / iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Браузер';

/** Обязательность кода по ролям — для администратора. */
function PolicyEditor() {
  const [p, setP] = useState<Policy | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { api<Policy>('GET', '/auth/two-factor/policy').then(setP).catch((e) => setError(e.message)); }, []);
  if (!p) return error ? <p role="alert" className="b-err text-sm">{error}</p> : null;
  const toggle = async (key: string) => {
    const required = p.required.includes(key) ? p.required.filter((k) => k !== key) : [...p.required, key];
    setError(''); setMsg('');
    try { await api('PUT', '/auth/two-factor/policy', { required }); setP({ ...p, required }); setMsg('Сохранено'); } catch (e) { setError((e as Error).message); }
  };
  return (
    <details className="mt-3">
      <summary className="cursor-pointer font-medium">Администратору: обязательный вход с кодом для ролей</summary>
      <p className="muted text-xs mt-2">Для отмеченных ролей код спрашивается всегда: в Telegram, если сотрудник его подключил, иначе на почту{p.email ? '' : ' (почта на сервере не настроена — только Telegram)'}. Если ни того, ни другого нет — вход без кода, с записью в журнал.</p>
      <div className="flex flex-wrap gap-3 mt-2">
        {p.roles.map((r) => <label key={r.key} className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={p.required.includes(r.key)} onChange={() => toggle(r.key)} /> {r.label}</label>)}
      </div>
      {msg && <p role="status" className="b-ok text-xs mt-1">{msg}</p>}
      {error && <p role="alert" className="b-err text-xs mt-1">{error}</p>}
    </details>
  );
}

/** «Вход с кодом»: после пароля — код в Telegram или на почту; запомненные устройства. */
export function TwoFactorSettings() {
  const { can } = useSession();
  const [s, setS] = useState<State | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(() => api<State>('GET', '/auth/two-factor').then(setS).catch((e) => setError(e.message)), []);
  useEffect(() => { void load(); }, [load]);
  if (!s) return error ? <p role="alert" className="b-err text-sm">{error}</p> : null;
  const set = async (mode: State['mode']) => {
    setError(''); setMsg('');
    try { await api('PUT', '/auth/two-factor', { mode }); setMsg(mode === 'off' ? 'Вход с кодом выключен' : 'Готово: при следующем входе спросим код'); await load(); } catch (e) { setError((e as Error).message); }
  };
  const forget = async () => {
    if (!await confirmDialog('Забыть все запомненные устройства? На каждом при следующем входе спросят код.')) return;
    try { await api('DELETE', '/auth/two-factor/devices'); await load(); } catch (e) { setError((e as Error).message); }
  };
  const opt = (mode: State['mode'], label: string, note: string, disabled = false) => (
    <label className={`flex items-start gap-2 text-sm ${disabled ? 'opacity-50' : ''}`}>
      <input type="radio" name="tf" className="mt-1" checked={s.mode === mode} disabled={disabled} onChange={() => set(mode)} />
      <span><b>{label}</b><span className="muted block text-xs">{note}</span></span>
    </label>
  );
  return (
    <section id="two-factor" className="panel w-full max-w-sm p-6 space-y-3" aria-label="Вход с кодом" style={{ boxShadow: 'var(--shadow-md)' }}>
      <h2 className="font-semibold">🔐 Вход с кодом</h2>
      <p className="muted text-xs">После пароля сайт спросит одноразовый код — даже если пароль узнают, без вашего телефона или почты не войти.{s.required ? ' Для вашей роли вход с кодом обязателен.' : ''}</p>
      {!s.required && opt('off', 'Выключен', 'Только пароль')}
      {opt('telegram', 'Код в Telegram', s.channels.telegram ? 'Придёт от бота документов' : 'Сначала подключите Telegram: откройте бот документов и войдите почтой и паролем', !s.channels.telegram)}
      {opt('email', 'Код на почту', s.channels.email ? `Придёт на ${s.email}` : 'Отправка почты на сервере не настроена', !s.channels.email)}
      {s.required && s.mode === 'off' && <p className="muted text-xs">Сейчас код придёт в Telegram, а если он не подключён — на почту.</p>}
      {s.devices.length > 0 && (
        <div className="text-xs space-y-1">
          <div className="font-medium">Запомненные устройства (вход без кода 30 дней):</div>
          {s.devices.map((d) => <div key={d.id} className="muted">{device(d.userAgent)} · с {dt(d.createdAt)}{d.lastUsedAt ? ` · последний вход ${dt(d.lastUsedAt)}` : ''}</div>)}
          <button className="btn btn-sm" onClick={forget}>Забыть все устройства</button>
        </div>
      )}
      {msg && <p role="status" className="b-ok text-xs">{msg}</p>}
      {error && <p role="alert" className="b-err text-xs">{error}</p>}
      {can('settings.manage') && <PolicyEditor />}
    </section>
  );
}
