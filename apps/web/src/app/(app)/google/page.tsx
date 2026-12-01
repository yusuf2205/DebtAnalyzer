'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';

export default function Page() { return <Suspense fallback={<p className="muted">Загрузка…</p>}><GooglePage /></Suspense>; }

const STATUS: Record<string, [string, string]> = { CHANGES: ['Есть изменения', 'b-warn'], UNCHANGED: ['Без изменений', 'b-ok'], APPLIED: ['Применено автоматически', 'b-ok'], ERROR: ['Ошибка', 'b-err'] };
const dt = (v?: string | null) => (v ? new Date(v).toLocaleString('ru-RU') : '—');

function GooglePage() {
  const { can } = useSession();
  const sp = useSearchParams();
  const manage = can('integrations.manage');
  const [status, setStatus] = useState<any>(null);
  const [sources, setSources] = useState<any[] | null>(null);
  const [error, setError] = useState(sp.get('error') ?? '');
  const [notice, setNotice] = useState(sp.get('connected') ? 'Google-аккаунт подключён' : '');
  const [needAuth, setNeedAuth] = useState(false);
  const [busy, setBusy] = useState('');

  const [url, setUrl] = useState('');
  const [insp, setInsp] = useState<any>(null);
  const [sheet, setSheet] = useState('');
  const [year, setYear] = useState(String(new Date().getFullYear()));
  const [auto, setAuto] = useState(true);
  const [interval, setIntervalMin] = useState('60');
  const [live, setLive] = useState(false);

  const load = useCallback(() => {
    api('GET', '/google/status').then(setStatus).catch(() => {});
    api<any[]>('GET', '/google/sources').then(setSources).catch((e) => setError(e.message));
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setError(''); setNotice('');
    try { await fn(); } catch (e) { setError((e as Error).message); if (e instanceof ApiError && e.code === 'GOOGLE_ACCESS_REQUIRED') setNeedAuth(true); } finally { setBusy(''); }
  };

  const inspect = () => run('inspect', async () => {
    setNeedAuth(false); setInsp(null);
    const r = await api('POST', '/google/sources/inspect', { url });
    setInsp(r); setSheet(r.suggestedSheet ?? '');
  });

  const create = () => run('create', async () => {
    const r = await api('POST', '/google/sources', { url, sheetName: sheet, planYear: Number(year), autoSync: auto || live, intervalMinutes: live ? 1 : Number(interval), liveSync: live, syncNow: true });
    setUrl(''); setInsp(null); load();
    if (r.syncError) setError(`Источник сохранён, но первая загрузка не удалась: ${r.syncError}`);
    else if (r.sync?.batchId) location.href = `/imports/${r.sync.batchId}`;
    else setNotice('Источник подключён');
  });

  const connect = (write = false) => run('oauth', async () => { const r = await api('GET', `/google/oauth/start${write ? '?write=1' : ''}`); location.href = r.url; });
  const setSource = (id: string, patch: Record<string, unknown>) => run(`set-${id}`, async () => { await api('PATCH', `/google/sources/${id}`, patch); load(); });
  const runLive = (id: string, force = false) => run(`live-${id}`, async () => { const r = await api<any>('POST', `/sheet-sync/sources/${id}/run`, { force }); load(); setNotice(r.push?.blocked ? 'Запись не выполнена: слишком много ячеек — подтвердите кнопкой «Записать всё»' : r.push?.written ? `Записано в таблицу ячеек: ${r.push.written}` : 'Синхронизировано'); });
  const syncNow = (id: string) => run(`sync-${id}`, async () => {
    const r = await api('POST', `/google/sources/${id}/sync`);
    load();
    if (r.status === 'CHANGES' && r.batchId) location.href = `/imports/${r.batchId}`; else setNotice('Таблица не изменилась с прошлой синхронизации');
  });

  return (
    <div className="space-y-4 max-w-5xl">
      <div><h1 className="text-xl font-semibold">Google Sheets</h1>
        <p className="muted">Вставьте ссылку на таблицу — система будет читать из неё данные. По умолчанию таблица не изменяется: запись в неё включается отдельно, и только если вы дали на это разрешение. Новые данные сначала показываются как предпросмотр изменений и применяются только после вашего подтверждения.</p></div>
      {error && <p role="alert" className="b-err">{error}</p>}
      {notice && <p className="b-ok">{notice}</p>}

      {manage && (
        <section className="panel p-4 space-y-3">
          <h2 className="font-semibold">Подключить таблицу</h2>
          <div className="flex gap-2 flex-wrap">
            <input className="input flex-1 min-w-72" placeholder="https://docs.google.com/spreadsheets/d/…" value={url} onChange={(e) => { setUrl(e.target.value); setInsp(null); }} />
            <button className="btn btn-primary" disabled={busy === 'inspect' || url.trim().length < 10} onClick={inspect}>{busy === 'inspect' ? 'Проверка…' : 'Проверить доступ'}</button>
          </div>
          <p className="muted text-xs">Доступ: если у таблицы включено «Все, у кого есть ссылка → Читатель», ключи не нужны. Закрытую таблицу можно читать через подключённый Google-аккаунт (только чтение).</p>

          {needAuth && (
            <div className="panel p-3" style={{ borderColor: 'var(--pending)' }}>
              {status?.oauthConfigured
                ? <><b className="b-warn">Таблица закрыта</b><p className="text-sm">Подключите Google-аккаунт, у которого есть доступ к этой таблице, и повторите проверку.</p><button className="btn mt-2" onClick={() => connect(false)}>Подключить Google-аккаунт</button></>
                : <><b className="b-warn">Таблица закрыта, а вход через Google на сервере не настроен</b><p className="text-sm">Либо откройте таблицу по ссылке («Все, у кого есть ссылка → Читатель»), либо администратор должен задать GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REDIRECT_URI / TOKEN_ENCRYPTION_KEY (см. docs/RUNBOOK.md).</p></>}
            </div>)}

          {insp && (
            <div className="space-y-3">
              <p className="text-sm">Доступ есть ({insp.mode === 'PUBLIC' ? 'по публичной ссылке' : 'через подключённый аккаунт'}){insp.title ? `: «${insp.title}»` : ''}. Выберите лист с реестром:</p>
              {insp.sheets.map((s: any) => (
                <label key={s.name} className="flex items-center gap-2" style={{ opacity: s.empty ? .55 : 1 }}>
                  <input type="radio" name="gs" checked={sheet === s.name} disabled={s.empty || !s.layoutDetected} onChange={() => setSheet(s.name)} />
                  <span>{s.name}</span><span className="muted text-xs">{s.empty ? 'пустой' : s.layoutDetected ? `${s.rowCount} строк, заголовки распознаны` : 'заголовки реестра не найдены'}{s.hidden ? ', скрыт' : ''}</span>
                </label>))}
              <div className="flex gap-4 flex-wrap items-center">
                <label className="flex items-center gap-2">Год плана (W1–W4)<input className="input w-24" value={year} onChange={(e) => setYear(e.target.value)} inputMode="numeric" /></label>
                <label className="flex items-center gap-2"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Обновлять автоматически</label>
                {auto && <label className="flex items-center gap-2">каждые<select className="input" value={interval} onChange={(e) => setIntervalMin(e.target.value)}>{[['15', '15 минут'], ['60', 'час'], ['180', '3 часа'], ['720', '12 часов'], ['1440', 'сутки']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>}
              </div>
              <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" style={{ accentColor: 'var(--accent)' }} checked={live} onChange={(e) => setLive(e.target.checked)} />Мгновенная синхронизация (раз в минуту; изменения таблицы применяются сами и подсвечиваются). Первый импорт всё равно подтверждаете вы.</label>
              <button className="btn btn-primary" disabled={busy === 'create' || !sheet || !/^\d{4}$/.test(year)} onClick={create}>{busy === 'create' ? 'Загрузка данных…' : 'Подключить и загрузить данные'}</button>
              <p className="muted text-xs">После загрузки откроется предпросмотр — данные попадут в систему только после вашего подтверждения.</p>
            </div>)}
        </section>)}

      <section className="space-y-2">
        <h2 className="font-semibold">Подключённые таблицы</h2>
        <div className="panel overflow-x-auto">
          <table className="tbl"><thead><tr><th>Таблица</th><th>Лист</th><th>Статус</th><th>Последняя синхронизация</th><th>Следующая</th><th>Изменения</th><th></th></tr></thead>
            <tbody>{sources?.map((s) => { const st = STATUS[s.lastStatus ?? ''] ?? ['Не запускалась', 'b-mute']; const c = s.lastChanges; return (
              <tr key={s.id}>
                <td className="max-w-64"><a className="underline" href={s.url} target="_blank" rel="noreferrer noopener">{s.name}</a><div className="muted text-xs">{s.mode === 'PUBLIC' ? 'публичная ссылка' : 'через аккаунт Google'}</div></td>
                <td>{s.sheetName}<div className="muted text-xs">план {s.planYear}</div></td>
                <td><span className={`badge ${st[1]}`}>{s.syncing ? 'Синхронизируется…' : st[0]}</span>{s.lastError && <div className="b-err text-xs max-w-64">{s.lastError}</div>}</td>
                <td>{dt(s.lastSyncAt)}</td><td>{s.autoSync ? dt(s.nextSyncAt) : <span className="muted">вручную</span>}</td>
                <td className="text-xs">{c ? <>+{c.added} новых · {c.changed} изм.{c.paidChanged ? <b className="b-warn"> ({c.paidChanged} по «Оплачено»)</b> : null} · −{c.removed}{c.blocked ? <span className="b-err"> · {c.blocked} заблокировано</span> : null}</> : '—'}
                  {s.lastBatchId && s.lastBatchStatus === 'ANALYZED' && <div><Link className="underline b-warn" href={`/imports/${s.lastBatchId}`}>Проверить и применить →</Link></div>}</td>
                <td className="whitespace-nowrap">{can('import.run') && <button className="btn" disabled={!!busy || s.syncing} onClick={() => syncNow(s.id)}>{busy === `sync-${s.id}` ? '…' : 'Синхронизировать'}</button>}{' '}
                  {manage && <>
                    <button className="btn" onClick={() => run('auto', async () => { await api('PATCH', `/google/sources/${s.id}`, { autoSync: !s.autoSync }); load(); })}>{s.autoSync ? 'Выкл. авто' : 'Вкл. авто'}</button>{' '}
                    <button className="btn" onClick={() => confirm('Удалить источник? Уже сохранённые договоры останутся.') && run('del', async () => { await api('DELETE', `/google/sources/${s.id}`); load(); })}>Удалить</button></>}</td>
              </tr>); })}
              {sources?.length === 0 && <tr><td colSpan={7} className="muted">Таблицы ещё не подключены</td></tr>}</tbody></table>
        </div>
      </section>

      {manage && sources && sources.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-semibold">Синхронизация в обе стороны</h2>
          {sources.map((s) => {
            const lp = s.lastPush;
            return (
              <div key={s.id} className="panel p-4 space-y-2">
                <div className="flex justify-between gap-2 flex-wrap items-center"><b>{s.name}</b>
                  <button className="btn" disabled={!!busy} onClick={() => runLive(s.id)}>{busy === `live-${s.id}` ? '…' : 'Синхронизировать сейчас'}</button></div>
                <label className="flex items-start gap-2 cursor-pointer"><input type="checkbox" className="mt-1" style={{ accentColor: 'var(--accent)' }} checked={s.liveSync} onChange={(e) => setSource(s.id, { liveSync: e.target.checked })} />
                  <span><b>Таблица → приложение: мгновенно.</b> Опрос раз в минуту; то, что изменили в таблице, применяется само и подсвечивается тем, у кого есть право «Видеть изменения из Google Sheets». Побеждает таблица только там, где её действительно изменили; несохранённые правки приложения не затираются.</span></label>
                <label className={`flex items-start gap-2 ${s.liveSync && status?.connection?.canWrite ? 'cursor-pointer' : 'opacity-60'}`}><input type="checkbox" className="mt-1" style={{ accentColor: 'var(--accent)' }} disabled={!s.liveSync || !status?.connection?.canWrite} checked={s.writeBack} onChange={(e) => setSource(s.id, { writeBack: e.target.checked })} />
                  <span><b>Приложение → таблица.</b> Правки договоров, планы по неделям и новые договоры записываются в нужные колонки и строки. Ячейки с формулами не перезаписываются.{!status?.connection?.canWrite && <span className="b-warn"> Нужно разрешение на запись — кнопка ниже.</span>}</span></label>
                {s.mode === 'PUBLIC' && status?.connection?.canWrite && (
                  <div className="text-sm flex gap-2 items-center flex-wrap ml-6"><span className="b-warn">Источник подключён по публичной ссылке — писать в таблицу можно только через аккаунт.</span>
                    <button className="btn" disabled={!!busy} onClick={() => run(`acc-${s.id}`, async () => { await api('POST', `/google/sources/${s.id}/use-account`); load(); setNotice(`Источник теперь читается через ${status.connection!.email ?? 'аккаунт Google'} — запись в таблицу можно включить`); })}>Перевести на {status.connection.email ?? 'аккаунт'}</button></div>)}
                <label className={`flex items-start gap-2 ml-6 ${s.writeBack ? 'cursor-pointer' : 'opacity-60'}`}><input type="checkbox" className="mt-1" style={{ accentColor: 'var(--accent)' }} disabled={!s.writeBack} checked={s.writePaid} onChange={(e) => setSource(s.id, { writePaid: e.target.checked })} />
                  <span>Записывать подтверждённые платежи в «Оплачено» (денежное поле: приложение учитывает записанное как уже отражённое в остатке, двойного учёта нет)</span></label>
                {lp && (
                  <p className="text-sm">Последняя запись: {dt(lp.at)} — ячеек {lp.written}, новых строк {lp.rowsAppended}{lp.paidSynced ? `, оплат ${lp.paidSynced}` : ''}{lp.skipped?.length ? `, пропущено ${lp.skipped.length}` : ''}
                    {lp.error && <span className="b-err"> · ошибка: {lp.error}</span>}</p>)}
                {lp?.blocked && (
                  <div className="panel p-3 space-y-1" style={{ borderColor: 'var(--pending)' }}>
                    <b className="b-warn">Запись приостановлена: к записи {lp.blocked.planned} ячеек (предел без подтверждения — {lp.blocked.limit}).</b>
                    <p className="text-sm muted">Так бывает при первом включении, если данные приложения и таблицы заметно расходятся. Проверьте и подтвердите — тогда всё будет записано в таблицу.</p>
                    <button className="btn btn-primary" disabled={!!busy} onClick={() => confirm(`Записать в таблицу ${lp.blocked.planned} ячеек?`) && runLive(s.id, true)}>Записать всё ({lp.blocked.planned})</button>
                  </div>)}
                {s.liveSync && <HookBlock source={s} onChange={load} />}
                {lp?.skipped?.length > 0 && <details><summary className="text-sm cursor-pointer">Что пропущено ({lp.skipped.length})</summary><ul className="text-xs list-disc pl-5">{lp.skipped.slice(0, 20).map((x: any, i: number) => <li key={i}>{x.contract ?? '—'}: {x.field} — {x.reason}</li>)}</ul></details>}
              </div>);
          })}
        </section>)}

      {manage && (
        <section className="panel p-4 space-y-2">
          <h2 className="font-semibold">Google-аккаунт: запись в таблицу и копии в Google Drive</h2>
          <p className="muted text-sm">Одно подключение даёт: запись правок приложения в таблицу, чтение закрытых таблиц и резервные копии вне NAS в папку приложения на вашем Google Drive (доступ только к этой папке, не ко всему Диску).</p>
          {!status?.oauthConfigured
            ? <OauthSetup redirectUri={status?.redirectUri ?? null} />
            : status.connection
              ? <div className="flex gap-3 items-center flex-wrap"><span>Подключён: <b>{status.connection.email ?? 'аккаунт Google'}</b> <span className="muted text-xs">(права: {status.connection.canWrite ? 'чтение и запись таблиц' : 'только чтение таблиц'}{status.connection.canDrive ? ', копии в Google Drive' : ''})</span></span>
                  {(!status.connection.canWrite || !status.connection.canDrive) && <button className="btn btn-primary" onClick={() => connect(true)}>Разрешить запись в таблицы и копии в Drive</button>}
                  <button className="btn" onClick={() => run('disc', async () => { await api('POST', '/google/oauth/disconnect'); load(); })}>Отключить</button></div>
              : <div className="flex gap-2 flex-wrap"><button className="btn" onClick={() => connect(false)}>Подключить (только чтение)</button><button className="btn btn-primary" onClick={() => connect(true)}>Подключить: запись в таблицы и копии в Drive</button></div>}
        </section>)}
    </div>
  );
}

/**
 * «Сигнал из таблицы»: маленький скрипт Apps Script в самой таблице сообщает приложению о каждой правке —
 * изменение появляется через 2–3 секунды, а не при ближайшем опросе раз в минуту (опрос остаётся запасным путём).
 */
function HookBlock({ source, onChange }: { source: any; onChange: () => void }) {
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const url = token ? `${window.location.origin}/api/sheet-sync/hook/${token}` : '';
  const script = token ? `// Procurement Finance: сообщать приложению о каждой правке в таблице
const PF_URL = '${url}';

function pfNotify() {
  UrlFetchApp.fetch(PF_URL, { method: 'post', muteHttpExceptions: true });
}

// Запустите ОДИН раз (кнопка «Выполнить»), разрешите доступ — и всё.
function pfInstall() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'pfNotify') ScriptApp.deleteTrigger(t); });
  const ss = SpreadsheetApp.getActive();
  ScriptApp.newTrigger('pfNotify').forSpreadsheet(ss).onEdit().create();
  ScriptApp.newTrigger('pfNotify').forSpreadsheet(ss).onChange().create();
}
` : '';
  const create = async () => {
    if (source.hasHook && !window.confirm('Выдать новый ключ? Старый скрипт в таблице перестанет работать — его нужно будет заменить новым.')) return;
    setError('');
    try { const r = await api<{ token: string }>('POST', `/sheet-sync/sources/${source.id}/hook`); setToken(r.token); onChange(); } catch (e) { setError((e as Error).message); }
  };
  const drop = async () => {
    if (!window.confirm('Отключить сигнал из таблицы? Изменения будут приходить при опросе раз в минуту.')) return;
    await api('DELETE', `/sheet-sync/sources/${source.id}/hook`).catch((e) => setError((e as Error).message)); setToken(null); onChange();
  };
  const copy = async () => { try { await navigator.clipboard.writeText(script); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* выделите текст вручную */ } };
  return (
    <div className="panel p-3 space-y-2" style={{ background: 'var(--panel-2)' }}>
      <div className="flex justify-between gap-2 flex-wrap items-center">
        <span><b>Сигнал из таблицы: изменения за 2–3 секунды.</b> {source.hasHook ? <span className="badge b-ok">подключён</span> : <span className="muted text-sm">сейчас — опрос раз в минуту</span>}</span>
        <span className="flex gap-2">
          <button className="btn" onClick={create}>{source.hasHook ? 'Новый ключ' : 'Подключить'}</button>
          {source.hasHook && <button className="btn" onClick={drop}>Отключить</button>}
        </span>
      </div>
      {error && <p role="alert" className="b-err text-sm">{error}</p>}
      {token && (
        <div className="space-y-2 text-sm">
          <ol className="list-decimal pl-5 space-y-1">
            <li>Откройте таблицу → <b>Расширения → Apps Script</b>.</li>
            <li>Удалите всё в редакторе и вставьте скрипт ниже, нажмите «Сохранить».</li>
            <li>Выберите функцию <code>pfInstall</code> → <b>Выполнить</b> → разрешите доступ (один раз).</li>
            <li>Если сайт закрыт Cloudflare Access — добавьте правило <b>Bypass</b> для пути <code>/api/sheet-sync/hook/*</code> (инструкция в «Системе»).</li>
          </ol>
          <p className="b-warn text-xs">Ключ показывается один раз. Скопируйте скрипт сейчас; если потеряете — выдайте новый ключ.</p>
          <div className="flex justify-end"><button className="btn" onClick={copy}>{copied ? 'Скопировано ✓' : 'Скопировать скрипт'}</button></div>
          <pre className="text-xs overflow-x-auto p-2 rounded" style={{ background: 'var(--panel)', border: '1px solid var(--border)', maxHeight: 260 }}>{script}</pre>
        </div>)}
    </div>
  );
}

/** Пошаговая настройка входа через Google (делается один раз в Google Cloud Console владельцем таблицы). */
function OauthSetup({ redirectUri }: { redirectUri: string | null }) {
  const uri = redirectUri ?? 'https://finance.toppro.uz/api/google/oauth/callback';
  return (
    <details className="text-sm" open>
      <summary className="cursor-pointer b-warn">Вход через Google не настроен на сервере — 10 минут, один раз</summary>
      <ol className="list-decimal pl-5 space-y-1 mt-2">
        <li>Откройте <a className="underline" href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noreferrer">console.cloud.google.com</a> под аккаунтом, у которого есть доступ к таблице, и создайте проект (например, «Procurement Finance»).</li>
        <li><b>APIs &amp; Services → Library</b>: включите <b>Google Sheets API</b> и <b>Google Drive API</b>.</li>
        <li><b>OAuth consent screen</b>: тип <b>External</b>, название приложения, ваша почта; в <b>Test users</b> добавьте свой адрес Google (или опубликуйте приложение — тогда доступ не истекает через 7 дней).</li>
        <li><b>Credentials → Create credentials → OAuth client ID</b>, тип <b>Web application</b>; в <b>Authorized redirect URIs</b> вставьте: <code className="break-all">{uri}</code></li>
        <li>Впишите <b>Client ID</b> и <b>Client secret</b> в <code>.env</code> на NAS (или передайте тому, кто обслуживает сервер): <code>GOOGLE_CLIENT_ID</code>, <code>GOOGLE_CLIENT_SECRET</code>, <code>GOOGLE_REDIRECT_URI={uri}</code> — и перезапустите приложение.</li>
        <li>Вернитесь сюда и нажмите «Подключить»; затем у источника — «Перевести на аккаунт» и включите «Приложение → таблица»; в «Системе» включите копии в Google Drive.</li>
      </ol>
      <p className="muted text-xs mt-1">Если приложение в Google в режиме «Testing», доступ истекает через 7 дней — опубликуйте его (Publish app): для своих аккаунтов проверка Google не нужна.</p>
    </details>
  );
}
