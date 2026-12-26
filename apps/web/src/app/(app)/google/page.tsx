'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { confirmDialog } from '@/lib/dialogs';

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
    else if (r.sync?.applied) setNotice('Таблица подключена: это та же таблица, что уже загружена, — изменения из неё применены автоматически');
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

  const enableWrite = (id: string) => run(`ew-${id}`, async () => {
    await api('POST', `/google/sources/${id}/enable-write`); load();
    setNotice('Запись в таблицу включена: правки приложения и новые договоры будут появляться в таблице в течение минуты');
  });
  const setBackup = (enabled: boolean) => run('backup', async () => { await api('PUT', '/system/drive', { enabled, keepDays: 60 }); load(); setNotice(enabled ? 'Резервные копии в Google Drive включены (раз в сутки)' : 'Резервные копии в Google Drive выключены'); });

  if (!manage) return <div className="space-y-2 max-w-3xl"><h1 className="text-xl font-semibold">Google Sheets</h1><p className="muted">Подключение таблиц и Google Drive настраивает администратор. Данные из таблицы приходят в приложение сами.</p></div>;

  const conn = status?.connection;
  const ready = !!(status?.oauthConfigured && conn?.canWrite && conn?.canDrive);
  const drive = status?.drive;
  return (
    <div className="space-y-4 max-w-5xl">
      <div><h1 className="text-xl font-semibold">Google Sheets и Google Drive</h1>
        <p className="muted">Три шага: подключить Google-аккаунт → добавить таблицы ссылкой → всё остальное приложение делает само: читает таблицы, пишет в них правки, хранит копии договоров в Google Drive.</p></div>
      {error && <p role="alert" className="b-err">{error}</p>}
      {notice && <p className="b-ok">{notice}</p>}

      <section className="panel p-4 space-y-2">
        <h2 className="font-semibold">{ready ? '✅' : '1.'} Google-аккаунт</h2>
        {!status ? <p className="muted text-sm">Загрузка…</p>
          : !status.oauthConfigured ? <OauthSetup redirectUri={status.redirectUri ?? null} />
          : conn
            ? <div className="flex gap-3 items-center flex-wrap"><span>Подключён: <b>{conn.email ?? 'аккаунт Google'}</b> <span className="muted text-xs">({conn.canWrite ? 'чтение и запись таблиц' : 'только чтение таблиц'}{conn.canDrive ? ', копии в Google Drive' : ''})</span></span>
                {(!conn.canWrite || !conn.canDrive) && <button className="btn btn-primary" onClick={() => connect(true)}>Разрешить запись в таблицы и копии в Drive</button>}
                <button className="btn" onClick={async () => await confirmDialog('Отключить Google-аккаунт?') && run('disc', async () => { await api('POST', '/google/oauth/disconnect'); load(); })}>Отключить</button></div>
            : <div className="space-y-1"><button className="btn btn-primary" onClick={() => connect(true)}>Подключить Google</button>
                <p className="muted text-xs">Войдите аккаунтом, у которого есть доступ к таблицам. Приложение получит право читать и записывать таблицы и хранить свои файлы в своей папке на Google Drive (к остальному Диску доступа нет).</p></div>}
      </section>

      {manage && (
        <section className="panel p-4 space-y-3">
          <h2 className="font-semibold">2. Добавить таблицу</h2>
          <p className="muted text-sm">Вставьте ссылку на Google Таблицу. Таблиц может быть несколько — каждая добавляется так же. Новые договоры, созданные в приложении, записываются в первую таблицу с включённой записью.</p>
          <div className="flex gap-2 flex-wrap">
            <input className="input flex-1 min-w-72" placeholder="https://docs.google.com/spreadsheets/d/…" value={url} onChange={(e) => { setUrl(e.target.value); setInsp(null); }} />
            <button className="btn btn-primary" disabled={busy === 'inspect' || url.trim().length < 10} onClick={inspect}>{busy === 'inspect' ? 'Проверка…' : 'Проверить доступ'}</button>
          </div>
          <p className="muted text-xs">Подойдёт любая таблица, к которой есть доступ у подключённого аккаунта, или открытая по ссылке.</p>

          {needAuth && (
            <div className="panel p-3" style={{ borderColor: 'var(--pending)' }}>
              {status?.oauthConfigured
                ? <><b className="b-warn">Таблица закрыта</b><p className="text-sm">Подключите Google-аккаунт, у которого есть доступ к этой таблице, и повторите проверку.</p><button className="btn mt-2" onClick={() => connect(false)}>Подключить Google-аккаунт</button></>
                : <><b className="b-warn">Таблица закрыта, а Google-аккаунт ещё не подключён</b><p className="text-sm">Выполните шаг 1 или откройте таблицу по ссылке («Все, у кого есть ссылка → Читатель»).</p></>}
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
                <td className="whitespace-nowrap">{s.writeBack ? <span className="badge b-ok" title="Правки приложения записываются в таблицу">запись в таблицу ✓</span>
                    : conn?.canWrite ? <button className="btn btn-primary" disabled={!!busy} onClick={() => enableWrite(s.id)}>{busy === `ew-${s.id}` ? '…' : 'Включить запись в таблицу'}</button> : null}{' '}
                  {can('import.run') && <button className="btn" disabled={!!busy || s.syncing} onClick={() => syncNow(s.id)}>{busy === `sync-${s.id}` ? '…' : 'Синхронизировать'}</button>}{' '}
                  {manage && <>
                    <button className="btn" onClick={() => run('auto', async () => { await api('PATCH', `/google/sources/${s.id}`, { autoSync: !s.autoSync }); load(); })}>{s.autoSync ? 'Выкл. авто' : 'Вкл. авто'}</button>{' '}
                    <button className="btn" onClick={async () => await confirmDialog('Удалить источник? Уже сохранённые договоры останутся.') && run('del', async () => { await api('DELETE', `/google/sources/${s.id}`); load(); })}>Удалить</button></>}</td>
              </tr>); })}
              {sources?.length === 0 && <tr><td colSpan={7} className="muted">Таблицы ещё не подключены</td></tr>}</tbody></table>
        </div>
      </section>

      <DriveBlock drive={drive} conn={conn} busy={busy} onBackup={setBackup} />

      {manage && sources && sources.length > 0 && (
        <details className="space-y-3">
          <summary className="font-semibold cursor-pointer">Дополнительные настройки синхронизации</summary>
          {sources.map((s) => {
            const lp = s.lastPush;
            return (
              <div key={s.id} className="panel p-4 space-y-2">
                <div className="flex justify-between gap-2 flex-wrap items-center"><b>{s.name}</b>
                  <button className="btn" disabled={!!busy} onClick={() => runLive(s.id)}>{busy === `live-${s.id}` ? '…' : 'Синхронизировать сейчас'}</button></div>
                <label className="flex items-start gap-2 cursor-pointer"><input type="checkbox" className="mt-1" style={{ accentColor: 'var(--accent)' }} checked={s.liveSync} onChange={(e) => setSource(s.id, { liveSync: e.target.checked })} />
                  <span><b>Таблица → приложение: мгновенно.</b> Опрос раз в минуту; то, что изменили в таблице, применяется само и подсвечивается тем, у кого есть право «Видеть изменения из Google Sheets». Побеждает таблица только там, где её действительно изменили; несохранённые правки приложения не затираются.</span></label>
                <label className={`flex items-start gap-2 ${s.liveSync && status?.connection?.canWrite ? 'cursor-pointer' : 'opacity-60'}`}><input type="checkbox" className="mt-1" style={{ accentColor: 'var(--accent)' }} disabled={!s.liveSync || !status?.connection?.canWrite} checked={s.writeBack} onChange={(e) => setSource(s.id, { writeBack: e.target.checked })} />
                  <span><b>Приложение → таблица.</b> Правки договоров, планы по неделям и новые договоры записываются в нужные колонки и строки. Ячейки с формулами не перезаписываются. Строки договоров закрашиваются по оплате: <span style={{ background: '#d9ead3', color: '#1f3d1f', padding: '0 4px', borderRadius: 3 }}>зелёная</span> — оплачен полностью, <span style={{ background: '#fff2cc', color: '#4d3a00', padding: '0 4px', borderRadius: 3 }}>жёлтая</span> — частично.{!status?.connection?.canWrite && <span className="b-warn"> Нужно разрешение на запись — кнопка ниже.</span>}</span></label>
                {s.mode === 'PUBLIC' && status?.connection?.canWrite && (
                  <div className="text-sm flex gap-2 items-center flex-wrap ml-6"><span className="b-warn">Источник подключён по публичной ссылке — писать в таблицу можно только через аккаунт.</span>
                    <button className="btn" disabled={!!busy} onClick={() => run(`acc-${s.id}`, async () => { await api('POST', `/google/sources/${s.id}/use-account`); load(); setNotice(`Источник теперь читается через ${status.connection!.email ?? 'аккаунт Google'} — запись в таблицу можно включить`); })}>Перевести на {status.connection.email ?? 'аккаунт'}</button></div>)}
                <label className={`flex items-start gap-2 ml-6 ${s.writeBack ? 'cursor-pointer' : 'opacity-60'}`}><input type="checkbox" className="mt-1" style={{ accentColor: 'var(--accent)' }} disabled={!s.writeBack} checked={s.writePaid} onChange={(e) => setSource(s.id, { writePaid: e.target.checked })} />
                  <span>Записывать подтверждённые платежи в «Оплачено» (денежное поле: приложение учитывает записанное как уже отражённое в остатке, двойного учёта нет)</span></label>
                {lp && (
                  <p className="text-sm">Последняя запись: {dt(lp.at)} — ячеек {lp.written}, новых строк {lp.rowsAppended}{lp.paidSynced ? `, оплат ${lp.paidSynced}` : ''}{lp.painted ? `, закрашено строк ${lp.painted}` : ''}{lp.skipped?.length ? `, пропущено ${lp.skipped.length}` : ''}
                    {lp.error && <span className="b-err"> · ошибка: {lp.error}</span>}</p>)}
                {lp?.blocked && (
                  <div className="panel p-3 space-y-1" style={{ borderColor: 'var(--pending)' }}>
                    <b className="b-warn">Запись приостановлена: к записи {lp.blocked.planned} ячеек (предел без подтверждения — {lp.blocked.limit}).</b>
                    <p className="text-sm muted">Так бывает при первом включении, если данные приложения и таблицы заметно расходятся. Проверьте и подтвердите — тогда всё будет записано в таблицу.</p>
                    <button className="btn btn-primary" disabled={!!busy} onClick={async () => await confirmDialog(`Записать в таблицу ${lp.blocked.planned} ячеек?`) && runLive(s.id, true)}>Записать всё ({lp.blocked.planned})</button>
                  </div>)}
                {s.liveSync && <HookBlock source={s} onChange={load} />}
                {lp?.skipped?.length > 0 && <details><summary className="text-sm cursor-pointer">Что пропущено ({lp.skipped.length})</summary><ul className="text-xs list-disc pl-5">{lp.skipped.slice(0, 20).map((x: any, i: number) => <li key={i}>{x.contract ?? '—'}: {x.field} — {x.reason}</li>)}</ul></details>}
              </div>);
          })}
        </details>)}
    </div>
  );
}

/** Шаг 3: Google Drive — копии файлов договоров и резервные копии базы. Папки создаёт приложение; их можно переместить куда угодно на Диске. */
function DriveBlock({ drive, conn, busy, onBackup }: { drive: any; conn: any; busy: string; onBackup: (on: boolean) => void }) {
  if (!drive) return null;
  return (
    <section className="panel p-4 space-y-2">
      <h2 className="font-semibold">{drive.available && drive.backup.enabled ? '✅' : '3.'} Google Drive</h2>
      {!drive.available ? <p className="muted text-sm">Станет доступно после шага 1 (с разрешением на копии в Drive). Ссылку на папку давать не нужно — приложение само создаст свои папки на Диске подключённого аккаунта.</p> : (<>
        <div className="text-sm space-y-1">
          <p><b>Файлы договоров</b> (всё, что прикреплено в «Документы», в том числе через бота): хранятся на сервере и копируются на Google Drive в папку «Procurement Finance — договоры», внутри — по поставщикам.{' '}
            {drive.docs.folderUrl ? <a className="underline" href={drive.docs.folderUrl} target="_blank" rel="noreferrer">Открыть папку</a> : <span className="muted">Папка появится с первым файлом.</span>}</p>
          <p className="muted text-xs">Скопировано файлов: {drive.docs.sent}{drive.docs.pending ? ` · ждут отправки: ${drive.docs.pending} (отправляются автоматически каждые 5 минут)` : ''}</p>
        </div>
        <div className="text-sm flex gap-2 items-center flex-wrap">
          <span><b>Резервные копии базы</b> (раз в сутки, хранятся 60 дней): {drive.backup.enabled ? <span className="badge b-ok">включены</span> : <span className="badge b-mute">выключены</span>}</span>
          {drive.backup.folderUrl && <a className="underline" href={drive.backup.folderUrl} target="_blank" rel="noreferrer">Открыть папку</a>}
          <button className={`btn ${drive.backup.enabled ? '' : 'btn-primary'}`} disabled={!!busy} onClick={() => onBackup(!drive.backup.enabled)}>{drive.backup.enabled ? 'Выключить' : 'Включить'}</button>
          {drive.backup.lastAt && <span className={`text-xs ${drive.backup.lastOk ? 'muted' : 'b-err'}`}>последняя: {new Date(drive.backup.lastAt).toLocaleString('ru-RU')}{drive.backup.lastOk === false ? ' — ошибка, подробности в «Системе»' : ''}</span>}
        </div>
        <p className="muted text-xs">Папки можно перемещать на Диске куда удобно — приложение продолжит класть файлы туда же. Аккаунт: {drive.email ?? conn?.email ?? '—'}.</p>
      </>)}
    </section>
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
    if (source.hasHook && !await confirmDialog('Выдать новый ключ? Старый скрипт в таблице перестанет работать — его нужно будет заменить новым.')) return;
    setError('');
    try { const r = await api<{ token: string }>('POST', `/sheet-sync/sources/${source.id}/hook`); setToken(r.token); onChange(); } catch (e) { setError((e as Error).message); }
  };
  const drop = async () => {
    if (!await confirmDialog('Отключить сигнал из таблицы? Изменения будут приходить при опросе раз в минуту.')) return;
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
        <li>Вернитесь сюда и нажмите «Подключить Google»; затем у таблицы — «Включить запись в таблицу», а в блоке Google Drive — резервные копии.</li>
      </ol>
      <p className="muted text-xs mt-1">Если приложение в Google в режиме «Testing», доступ истекает через 7 дней — опубликуйте его (Publish app): для своих аккаунтов проверка Google не нужна.</p>
    </details>
  );
}
