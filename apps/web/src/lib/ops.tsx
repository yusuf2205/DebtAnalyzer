'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { confirmDialog } from '@/lib/dialogs';

type Ops = {
  drive: { enabled: boolean; keepDays: number; folderId?: string | null; folderOwner?: string | null; lastAt?: string | null; lastOk?: boolean | null; lastDetail?: string | null; files: number; googleEmail: string | null; available: boolean };
  heartbeat: { url: string | null; lastAt?: string | null; lastOk?: boolean | null; lastDetail?: string | null };
  update: { configured: boolean; state: { at?: string; status?: string; current?: string | null; available?: string | null; detail?: string | null; mode?: string | null } | null; request: { at: string; byEmail: string } | null };
};
const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('ru-RU') : '—');
const UPD: Record<string, [string, string]> = { idle: ['ожидание', ''], 'waiting-ci': ['ждёт тестов на GitHub', 'b-warn'], running: ['обновляется…', 'b-warn'], ok: ['обновлено', 'b-ok'], failed: ['не удалось', 'b-err'] };

/** «Система»: копия в Google Drive, внешний сторож, обновление из GitHub. */
export function OpsPanel() {
  const [o, setO] = useState<Ops | null>(null);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(() => api<Ops>('GET', '/system/ops').then((r) => { setO(r); setUrl((u) => u || r.heartbeat.url || ''); }).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
  const run = async (k: string, fn: () => Promise<string | void>) => {
    setBusy(k); setError(''); setMsg('');
    try { const m = await fn(); if (m) setMsg(m); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  if (!o) return null;
  const d = o.drive, h = o.heartbeat, u = o.update;
  return (
    <>
      <section className="panel p-4 space-y-2">
        <h2 className="font-semibold">Копия вне NAS: Google Drive</h2>
        <p className="muted text-sm">Раз в час проверяется, появилась ли новая резервная копия, и она отправляется в папку «Procurement Finance — резервные копии» на Google Drive подключённого аккаунта. Проверяется размер; старше {d.keepDays} дн. удаляются (не меньше 7 последних копий остаются). Если NAS сгорит или его украдут — данные останутся.</p>
        {!d.available ? (
          <p className="text-sm b-warn">Нужно подключение Google с доступом к Drive: <Link className="underline" href="/google">Google Sheets → «Подключить Google»</Link>.</p>
        ) : (
          <div className="flex gap-3 items-center flex-wrap text-sm">
            <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" style={{ accentColor: 'var(--accent)', width: 16, height: 16 }} checked={d.enabled} disabled={!!busy} onChange={(e) => run('drive', async () => { await api('PUT', '/system/drive', { enabled: e.target.checked, keepDays: d.keepDays }); })} />Отправлять копии в Google Drive ({d.googleEmail})</label>
            <button className="btn" disabled={!!busy} onClick={() => run('drive-run', async () => { const r = await api<{ ok: boolean; detail: string }>('POST', '/system/drive/run'); if (!r.ok) throw new Error(r.detail); return r.detail; })}>{busy === 'drive-run' ? 'Отправка… (может занять минуты)' : 'Отправить сейчас'}</button>
          </div>
        )}
        {d.lastAt && <p className={`text-sm ${d.lastOk === false ? 'b-err' : ''}`}>Последняя отправка {when(d.lastAt)}: {d.lastDetail}</p>}
      </section>

      <section className="panel p-4 space-y-2">
        <h2 className="font-semibold">Внешний сторож</h2>
        <p className="muted text-sm">Если NAS выключится или пропадёт интернет, сам он сообщить об этом не сможет. Приложение каждые 5 минут отправляет «я жив» на внешний сервис; не пришёл сигнал — сервис сам пишет вам в Telegram или на почту. При проблемах «Системы» отправляется сигнал сбоя со списком проблем (без финансовых данных).</p>
        <ol className="list-decimal pl-5 text-sm space-y-0.5">
          <li>Зарегистрируйтесь на <a className="underline" href="https://healthchecks.io" target="_blank" rel="noreferrer">healthchecks.io</a> (бесплатно) → <b>Add Check</b>: Period <b>5 minutes</b>, Grace <b>10 minutes</b>.</li>
          <li><b>Integrations</b> → Telegram (или почта) — куда присылать тревогу.</li>
          <li>Скопируйте адрес вида <code>https://hc-ping.com/…</code> и вставьте ниже.</li>
        </ol>
        <div className="flex gap-2 flex-wrap items-center">
          <input className="input flex-1 min-w-[16rem]" placeholder="https://hc-ping.com/…" aria-label="Адрес внешнего сторожа" value={url} onChange={(e) => setUrl(e.target.value)} />
          <button className="btn btn-primary" disabled={!!busy} onClick={() => run('hb', async () => { const r = await api<{ ok: boolean }>('PUT', '/system/heartbeat', { url: url.trim() || null }); return url.trim() ? (r.ok ? 'Сигнал отправлен — проверьте, что сервис его получил' : 'Сохранено, но сервис не ответил — проверьте адрес') : 'Сторож отключён'; })}>{url.trim() ? 'Сохранить и проверить' : 'Отключить'}</button>
        </div>
        {h.url && h.lastAt && <p className={`text-sm ${h.lastOk === false ? 'b-err' : ''}`}>Последний сигнал {when(h.lastAt)}: {h.lastDetail}</p>}
      </section>

      <section className="panel p-4 space-y-2">
        <h2 className="font-semibold">Обновление приложения</h2>
        {!u.configured || !u.state ? (
          <p className="muted text-sm">Обновление из GitHub на NAS не настроено (deploy/install-auto-update.sh). Новые версии выкладываются вручную.</p>
        ) : (<>
          <p className="muted text-sm">NAS берёт с GitHub только версию, у которой прошли все тесты, делает резервную копию, обновляет сервисы по одному и при сбое возвращает прежнюю версию. Режим: {u.state.mode === 'auto' ? 'автоматически при появлении новой версии' : u.state.mode === 'off' ? 'выключено' : 'по кнопке'}.</p>
          <div className="text-sm flex gap-3 items-center flex-wrap">
            <span className={`badge ${UPD[u.state.status ?? 'idle']?.[1] ?? ''}`}>{UPD[u.state.status ?? 'idle']?.[0] ?? u.state.status}</span>
            <span>{u.state.detail}</span>
            <span className="muted text-xs">версия: {u.state.current?.slice(0, 7) ?? '—'}{u.state.available && u.state.available !== u.state.current ? ` → доступна ${u.state.available.slice(0, 7)}` : ''} · проверено {when(u.state.at)}</span>
          </div>
          {u.request ? <p className="text-sm b-warn">Заявка на обновление принята ({when(u.request.at)}, {u.request.byEmail}) — NAS начнёт в течение 5 минут.</p>
            : <button className="btn" disabled={!!busy || u.state.status === 'running'} onClick={async () => await confirmDialog('Обновить приложение до последней проверенной версии? Перед обновлением делается резервная копия; работа прервётся на 1–2 минуты.') && run('upd', async () => { await api('POST', '/system/update'); return 'Заявка принята'; })}>Обновить</button>}
        </>)}
      </section>
      {msg && <p className="text-sm b-ok">{msg}</p>}
      {error && <p role="alert" className="text-sm b-err">{error}</p>}
    </>
  );
}
