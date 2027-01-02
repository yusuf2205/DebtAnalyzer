'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { addPasskey, passkeysSupported } from '@/lib/passkeys';

type Device = { id: string; name: string; mobile: boolean; ip: string | null; createdAt: string; lastSeenAt: string; current: boolean; push: boolean };
const when = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (m < 6) return 'сейчас в сети';
  if (m < 60) return `${m} мин назад`;
  if (m < 24 * 60) return `${Math.round(m / 60)} ч назад`;
  return new Date(iso).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
};

/**
 * «Мои устройства»: где выполнен вход под этим сотрудником (компьютер, телефон, браузер), когда был в сети, включены ли
 * уведомления. Выйти на одном устройстве (потерян телефон) или на всех остальных — вместе со входом перестают приходить
 * и уведомления на то устройство.
 */
export default function DevicesPage() {
  const [items, setItems] = useState<Device[] | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(() => api<{ items: Device[] }>('GET', '/devices').then((r) => setItems(r.items)).catch((e) => setError((e as Error).message)), []);
  useEffect(() => { load(); }, [load]);

  const out = async (d: Device) => {
    if (!(await confirmDialog(`Выйти на устройстве «${d.name}»? Там придётся войти заново, уведомления туда больше не придут.`, { okLabel: 'Выйти на устройстве', tone: 'danger' }))) return;
    setError(''); setMsg('');
    try { await api('DELETE', `/devices/${d.id}`); setMsg(`Выполнен выход на устройстве «${d.name}».`); load(); } catch (e) { setError((e as Error).message); }
  };
  const outAll = async () => {
    if (!(await confirmDialog('Выйти на всех устройствах, кроме этого? Везде, кроме этого устройства, придётся войти заново.', { okLabel: 'Выйти на всех других', tone: 'danger' }))) return;
    setError(''); setMsg('');
    try { const r = await api<{ revoked: number }>('POST', '/devices/logout-others'); setMsg(r.revoked ? `Выполнен выход на других устройствах: ${r.revoked}.` : 'Других устройств не было.'); load(); } catch (e) { setError((e as Error).message); }
  };
  const others = items?.filter((d) => !d.current).length ?? 0;
  return (
    <div className="space-y-4 max-w-3xl">
      <div>
        <h1 className="text-xl font-semibold">Мои устройства</h1>
        <p className="muted text-sm">Где вы вошли на сайт или в приложение. Не узнаёте устройство или потеряли телефон — нажмите «Выйти» рядом с ним и смените пароль.</p>
      </div>
      {error && <p className="b-err" role="alert">{error}</p>}
      {msg && <p className="b-ok" role="status">{msg}</p>}
      {!items ? <p className="muted">Загрузка…</p> : (
        <ul className="space-y-2" aria-label="Устройства">
          {items.map((d) => (
            <li key={d.id} className="panel p-3 flex items-center gap-3 flex-wrap device-row">
              <span className="text-2xl" aria-hidden="true">{d.mobile ? '📱' : '💻'}</span>
              <span className="flex-1 min-w-0">
                <span className="block font-semibold">{d.name}{d.current && <span className="badge b-ok text-xs ml-2">это устройство</span>}</span>
                <span className="block text-xs muted">{d.current ? 'сейчас в сети' : when(d.lastSeenAt)} · вход {new Date(d.createdAt).toLocaleDateString('ru-RU')}{d.ip ? ` · IP ${d.ip}` : ''} · {d.push ? '🔔 уведомления включены' : 'без уведомлений'}</span>
              </span>
              {!d.current && <button type="button" className="btn btn-sm" onClick={() => out(d)} aria-label={`Выйти на устройстве ${d.name}`}>Выйти</button>}
            </li>))}
        </ul>)}
      {others > 0 && <button type="button" className="btn" onClick={outAll}>Выйти на всех других устройствах ({others})</button>}
      <Passkeys />
      <p className="muted text-sm">Войти на компьютере без пароля: на странице входа — «Вход по QR-коду с телефона». Сменить пароль — <Link className="underline" href="/change-password">здесь</Link>.</p>
    </div>
  );
}

type Key = { id: string; name: string; createdAt: string; lastUsedAt: string | null };

/** Вход по отпечатку / Face ID / Windows Hello: ключи этого сотрудника и кнопка «включить на этом устройстве». */
function Passkeys() {
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(() => api<{ items: Key[] }>('GET', '/passkeys').then((r) => setKeys(r.items)).catch((e) => setError((e as Error).message)), []);
  useEffect(() => { setOk(passkeysSupported()); load(); }, [load]);
  const add = async () => {
    setBusy(true); setError(''); setMsg('');
    try { const k = await addPasskey(); setMsg(`Готово: на устройстве «${k.name}» теперь можно входить по отпечатку, лицу или PIN-коду — кнопка «Вход по отпечатку или Face ID» на странице входа.`); load(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const del = async (k: Key) => {
    if (!(await confirmDialog(`Удалить вход по отпечатку «${k.name}»? На том устройстве придётся входить по паролю.`, { okLabel: 'Удалить', tone: 'danger' }))) return;
    setError(''); setMsg('');
    try { await api('DELETE', `/passkeys/${k.id}`); setMsg(`Вход по отпечатку «${k.name}» удалён.`); load(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <section className="panel p-4 space-y-3" aria-label="Вход по отпечатку">
      <div>
        <h2 className="font-semibold">👆 Вход по отпечатку или Face ID</h2>
        <p className="muted text-sm">Без пароля и кода: телефон или компьютер спросит отпечаток, лицо или PIN-код (Windows Hello). Отпечаток не покидает устройство — на сервер передаётся только подпись.</p>
      </div>
      {error && <p className="b-err text-sm" role="alert">{error}</p>}
      {msg && <p className="b-ok text-sm" role="status">{msg}</p>}
      {keys && keys.length > 0 && (
        <ul className="space-y-1.5" aria-label="Ключи входа">
          {keys.map((k) => (
            <li key={k.id} className="flex items-center gap-3 flex-wrap text-sm">
              <span className="flex-1 min-w-0"><b>{k.name}</b> <span className="muted text-xs">· добавлен {new Date(k.createdAt).toLocaleDateString('ru-RU')}{k.lastUsedAt ? ` · последний вход ${when(k.lastUsedAt)}` : ''}</span></span>
              <button type="button" className="btn btn-sm" onClick={() => del(k)} aria-label={`Удалить вход по отпечатку ${k.name}`}>Удалить</button>
            </li>))}
        </ul>)}
      {ok ? <button type="button" className="btn btn-primary" disabled={busy} onClick={add}>{busy ? 'Ждём подтверждения…' : '➕ Включить на этом устройстве'}</button>
        : <p className="muted text-sm">На этом устройстве или в этом браузере вход по отпечатку недоступен.</p>}
    </section>
  );
}
