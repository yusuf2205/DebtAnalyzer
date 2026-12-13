'use client';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, money } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { useSession } from '@/lib/session';
import { CURRENCIES } from '@/lib/ui';
import { confirmDialog, promptDialog } from '@/lib/dialogs';

type Blocked = { batchId: string; identityKey: string; rowNumber: number; supplier: string | null; contractNo: string | null; goods: string | null; amount: string | null; currencyRaw: string | null; reasons: string[]; currencyFixable: boolean; fix: string | null };
type Issue = { identityKey: string; code: string; label: string; rowNumber: number; cell: string | null; message: string; original: string | null; supplier: string | null; contractNo: string | null; amount: string | null; currency: string | null; contractId: string | null; ack: { at: string; note: string | null } | null };
type Overview = {
  batches: { id: string; sheetName: string | null; committedAt: string; filename: string; spreadsheetId: string | null }[];
  blocked: Blocked[]; issues: Issue[]; byCode: Record<string, { label: string; open: number; total: number }>;
  counts: { blocked: number; blockedFixable: number; openIssues: number };
};

const sheetLink = (spreadsheetId: string | null | undefined, cell?: string | null) =>
  spreadsheetId ? `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit${cell ? `#range=${cell}` : ''}` : null;

/** Строка без валюты: выбрать валюту и загрузить договор. */
function BlockedRow({ b, spreadsheetId, onDone }: { b: Blocked; spreadsheetId: string | null; onDone: () => void }) {
  const { can } = useSession();
  const [cur, setCur] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    if (!cur) return;
    if (!await confirmDialog(`Загрузить договор ${b.contractNo ?? ''} (${b.supplier ?? ''}) на ${b.amount} ${cur}? Валюта запомнится для этой строки и при включённой записи появится в таблице.`)) return;
    setBusy(true); setError('');
    try { await api('POST', '/data-quality/currency', { batchId: b.batchId, rowNumber: b.rowNumber, currency: cur }); onDone(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const link = sheetLink(spreadsheetId, `A${b.rowNumber}`);
  return (
    <li className="py-2 border-b last:border-b-0" style={{ borderColor: 'var(--border)' }}>
      <div className="flex justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <b>{b.supplier ?? 'без контрагента'}</b> · {b.contractNo ?? 'без номера'}{b.goods && <span className="muted"> · {b.goods}</span>}
          <div className="text-sm"><span className="tabular-nums font-semibold">{b.amount ? money(b.amount) : '—'}</span>{b.currencyRaw && <span className="muted"> · в таблице валюта: «{b.currencyRaw}»</span>}</div>
          <div className="text-xs b-err">{b.reasons.join('; ')}</div>
        </div>
        <div className="text-xs muted whitespace-nowrap">строка {b.rowNumber}{link && <> · <a className="underline" href={link} target="_blank" rel="noreferrer">открыть в таблице</a></>}</div>
      </div>
      {b.currencyFixable && can('import.commit') ? (
        <div className="flex items-center gap-2 mt-2 flex-wrap">
          <span className="text-sm">Валюта:</span>
          {CURRENCIES.map((c) => <button key={c} type="button" className={`chip ${cur === c ? 'chip-on' : ''}`} aria-pressed={cur === c} onClick={() => setCur(c)}>{c}</button>)}
          <button className="btn btn-primary" disabled={!cur || busy} onClick={save}>{busy ? 'Загрузка…' : 'Загрузить договор'}</button>
          {error && <span role="alert" className="b-err text-sm">{error}</span>}
        </div>
      ) : (
        <p className="text-xs muted mt-1">{b.currencyFixable ? 'Выбрать валюту может пользователь с правом «Сохранение импорта в базу».' : 'Исправьте строку в таблице — после синхронизации она загрузится сама.'}</p>
      )}
    </li>
  );
}

function IssueRow({ i, spreadsheetId, onDone }: { i: Issue; spreadsheetId: string | null; onDone: () => void }) {
  const { can } = useSession();
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    let note: string | null = null;
    if (!i.ack) { note = await promptDialog('Отметить как разобранное. Комментарий (необязательно):', ''); if (note === null) return; }
    setBusy(true);
    try { await api('POST', i.ack ? '/data-quality/unack' : '/data-quality/ack', { identityKey: i.identityKey, code: i.code, ...(note ? { note } : {}) }); onDone(); } finally { setBusy(false); }
  };
  const link = sheetLink(spreadsheetId, i.cell);
  return (
    <li className={`py-2 border-b last:border-b-0 text-sm ${i.ack ? 'opacity-60' : ''}`} style={{ borderColor: 'var(--border)' }}>
      <div className="flex justify-between gap-3 flex-wrap">
        <span className="min-w-0">
          {i.contractId ? <Link className="underline font-semibold" href={`/contracts/${i.contractId}`}>{i.contractNo ?? 'договор'}</Link> : <b>{i.contractNo ?? 'без номера'}</b>}
          <span className="muted"> · {i.supplier}</span>
          {i.amount && <span className="tabular-nums"> · {money(i.amount)} {i.currency}</span>}
        </span>
        <span className="text-xs muted whitespace-nowrap">строка {i.rowNumber}{i.cell ? `, ячейка ${i.cell}` : ''}{link && <> · <a className="underline" href={link} target="_blank" rel="noreferrer">в таблице</a></>}</span>
      </div>
      <div className="text-xs muted">{i.message}</div>
      {i.ack && <div className="text-xs">✓ разобрано {new Date(i.ack.at).toLocaleDateString('ru-RU')}{i.ack.note ? `: ${i.ack.note}` : ''}</div>}
      {can('import.run') && <button className="btn mt-1" style={{ padding: '2px 10px' }} disabled={busy} onClick={toggle}>{i.ack ? 'Вернуть в список' : 'Разобрано'}</button>}
    </li>
  );
}

export default function DataQualityPage() {
  const { can } = useSession();
  const [d, setD] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [code, setCode] = useState<string>('');
  const [showAck, setShowAck] = useState(false);
  const load = useCallback(() => api<Overview>('GET', '/data-quality').then((r) => { setD(r); setError(''); }).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load);
  const sid = d?.batches.find((b) => b.spreadsheetId)?.spreadsheetId ?? null;
  const shown = useMemo(() => (d?.issues ?? []).filter((i) => (!code || i.code === code) && (showAck || !i.ack)), [d, code, showAck]);
  if (!can('import.view')) return <p role="alert" className="b-err">Недостаточно прав.</p>;

  return (
    <div className="space-y-4 max-w-5xl">
      <div>
        <h1 className="text-xl font-semibold">Качество данных</h1>
        <p className="muted">Что из реестра не попало в приложение и что в самой таблице выглядит подозрительно. Источник — последняя загруженная версия реестра{d?.batches[0] ? ` (${new Date(d.batches[0].committedAt).toLocaleString('ru-RU')})` : ''}. Страница обновляется сама.</p>
      </div>
      {error && <p role="alert" className="b-err">{error}</p>}
      {!d ? <p className="muted">Загрузка…</p> : (<>
        <section className="panel p-4 space-y-2" style={d.counts.blocked ? { borderColor: 'var(--danger, #c0392b)' } : undefined}>
          <h2 className="font-semibold">Не загружены в приложение {d.counts.blocked > 0 && <span className="badge b-err">{d.counts.blocked}</span>}</h2>
          {d.blocked.length === 0 ? <p className="muted text-sm">Все строки реестра загружены.</p> : (<>
            <p className="text-sm muted">Долг по этим строкам сейчас нигде не учитывается.{d.counts.blockedFixable ? ' Для строк без валюты выберите валюту — договор загрузится сразу.' : ''}</p>
            <ul>{d.blocked.map((b) => <BlockedRow key={`${b.batchId}-${b.rowNumber}`} b={b} spreadsheetId={sid} onDone={load} />)}</ul>
          </>)}
        </section>

        <section className="panel p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h2 className="font-semibold">Проверить в таблице {d.counts.openIssues > 0 && <span className="badge b-warn">{d.counts.openIssues}</span>}</h2>
            <label className="text-sm flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={showAck} onChange={(e) => setShowAck(e.target.checked)} style={{ accentColor: 'var(--accent)' }} />показывать разобранные</label>
          </div>
          <div className="flex gap-2 flex-wrap">
            <button className={`chip ${!code ? 'chip-on' : ''}`} aria-pressed={!code} onClick={() => setCode('')}>Все</button>
            {Object.entries(d.byCode).map(([k, v]) => <button key={k} className={`chip ${code === k ? 'chip-on' : ''}`} aria-pressed={code === k} onClick={() => setCode(k)}>{v.label} ({v.open}{v.total !== v.open ? ` из ${v.total}` : ''})</button>)}
          </div>
          {shown.length === 0 ? <p className="muted text-sm">{d.issues.length ? 'Всё разобрано.' : 'Замечаний нет.'}</p> : <ul>{shown.slice(0, 300).map((i) => <IssueRow key={`${i.identityKey}|${i.code}`} i={i} spreadsheetId={sid} onDone={load} />)}</ul>}
          {shown.length > 300 && <p className="muted text-xs">Показаны первые 300 из {shown.length} — выберите тип замечания выше.</p>}
        </section>
      </>)}
    </div>
  );
}
