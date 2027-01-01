'use client';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveRefresh } from '@/lib/live';
import { api, money } from '@/lib/api';
import { useSession } from '@/lib/session';
import { ContractPicker, CURRENCIES, type PickedContract } from '@/lib/ui';
import { confirmDialog, promptDialog } from '@/lib/dialogs';

type St = { id: string; filename: string; accountNo: string | null; currency: string; createdAt: string; periodFrom: string | null; periodTo: string | null; counts: Record<string, number> };
type Line = {
  id: string; rowNumber: number; date: string; amount: string; currency: string; counterparty: string | null; inn: string | null; purpose: string | null; docNo: string | null;
  status: string; matchKind: string | null; paymentId: string | null; note: string | null; supplier: { id: string; name: string } | null; contract: { id: string; number: string | null; supplier: { name: string } } | null;
  suggest: { requestId: string; contractNo: string | null } | null;
};
type Detail = {
  statement: Omit<St, 'counts'>; labels: Record<string, string>; totals: Record<string, { count: number; amount: string }>; lines: Line[]; matched: number;
  missing: { payments: { id: string; date: string; amount: string; currency: string; contract: { id: string; number: string | null }; supplier: string }[]; sheet: { id: string; at: string; delta: string; currency: string; contractId: string | null; contractNo: string | null; supplier: string | null }[] };
};
const TONE: Record<string, string> = { MATCHED: 'b-ok', CREATED: 'b-ok', UNMATCHED: 'b-err', IGNORED: '', DUPLICATE: '' };
const KIND: Record<string, string> = { payment: 'платёж приложения', sheet: '«Оплачено» в таблице', manual: 'вручную' };
const d = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString('ru-RU', { timeZone: 'UTC' });

function LineRow({ l, onDone }: { l: Line; onDone: () => void }) {
  const { can } = useSession();
  const [pick, setPick] = useState(false);
  const [c, setC] = useState<PickedContract | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (path: string, body?: unknown) => {
    setBusy(true); setError('');
    try { await api('POST', `/bank/lines/${l.id}/${path}`, body); setPick(false); onDone(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const edit = can('reconciliation.resolve');
  return (
    <li className="py-2 border-b last:border-b-0 text-sm" style={{ borderColor: 'var(--border)' }}>
      <div className="flex justify-between gap-3 flex-wrap">
        <span className="min-w-0"><span className="muted">{d(l.date)}{l.docNo ? ` · № ${l.docNo}` : ''} · </span><b>{l.counterparty ?? 'без получателя'}</b>{l.inn && <span className="muted"> · ИНН {l.inn}</span>}</span>
        <span className="tabular-nums font-semibold whitespace-nowrap">{money(l.amount, l.currency)}</span>
      </div>
      {l.purpose && <div className="text-xs muted">{l.purpose}</div>}
      <div className="text-xs flex gap-2 flex-wrap items-center mt-0.5">
        <span className={`badge ${TONE[l.status] ?? ''}`}>{{ MATCHED: 'учтено', UNMATCHED: 'нет в учёте', IGNORED: 'не про договоры', CREATED: 'создан платёж', DUPLICATE: 'повтор' }[l.status] ?? l.status}</span>
        {l.contract && <Link className="underline" href={`/contracts/${l.contract.id}`}>{l.contract.number ?? 'договор'} · {l.contract.supplier.name}</Link>}
        {l.matchKind && <span className="muted">({KIND[l.matchKind] ?? l.matchKind})</span>}
        {l.paymentId && <Link className="underline" href={`/payments?q=&contractId=${l.contract?.id ?? ''}`}>платёж</Link>}
        {l.note && <span className="muted">{l.note}</span>}
        {l.suggest && <span className="badge b-ok" title="Согласованная заявка на ту же сумму у этого поставщика">⚡ совпадает с заявкой по договору {l.suggest.contractNo ?? ''}</span>}
      </div>
      {edit && (
        <div className="flex gap-2 flex-wrap mt-1 items-center">
          {l.status === 'UNMATCHED' && <>
            <button className="btn" style={{ padding: '2px 10px' }} disabled={busy} onClick={() => setPick((x) => !x)}>{l.contract ? 'Другой договор' : 'Выбрать договор'}</button>
            {l.contract && can('payments.create') && <button className="btn btn-primary" style={{ padding: '2px 10px' }} disabled={busy} onClick={async () => await confirmDialog(`Создать платёж ${money(l.amount, l.currency)} от ${d(l.date)} по договору ${l.contract!.number ?? ''} и передать на подтверждение?`) && act('payment')}>Создать платёж</button>}
            {l.contract && <button className="btn" style={{ padding: '2px 10px' }} disabled={busy} onClick={async () => { const note = await promptDialog('Почему учтено (например, «внесено в таблицу до подключения синхронизации»):', 'учтено в таблице'); if (note) act('accept', { note }); }}>Учтено</button>}
            <button className="btn" style={{ padding: '2px 10px' }} disabled={busy} onClick={async () => { const note = await promptDialog('Что это (налог, зарплата, комиссия банка…):', 'не относится к договорам'); if (note) act('ignore', { note }); }}>Не про договоры</button>
          </>}
          {['MATCHED', 'IGNORED'].includes(l.status) && <button className="btn" style={{ padding: '2px 10px' }} disabled={busy} onClick={() => act('reopen')}>Пересверить</button>}
          {error && <span role="alert" className="b-err text-xs">{error}</span>}
        </div>
      )}
      {pick && (
        <div className="flex gap-2 items-center mt-2 flex-wrap">
          <div className="min-w-[18rem] flex-1"><ContractPicker value={c} onChange={setC} currency={l.currency} autoFocus /></div>
          <button className="btn btn-primary" disabled={!c || busy} onClick={() => act('contract', { contractId: c!.id })}>Сверить с этим договором</button>
        </div>
      )}
    </li>
  );
}

function Statement({ id, onChanged }: { id: string; onChanged: () => void }) {
  const [x, setX] = useState<Detail | null>(null);
  const [filter, setFilter] = useState('UNMATCHED');
  const [posting, setPosting] = useState(false);
  const [note, setNote] = useState('');
  const { can } = useSession();
  const load = useCallback(() => api<Detail>('GET', `/bank/statements/${id}`).then(setX), [id]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load);
  if (!x) return <p className="muted">Загрузка…</p>;
  const done = () => { load(); onChanged(); };
  const shown = x.lines.filter((l) => !filter || l.status === filter);
  return (
    <div className="space-y-3">
      <div className="flex gap-2 flex-wrap">
        <button className={`chip ${!filter ? 'chip-on' : ''}`} aria-pressed={!filter} onClick={() => setFilter('')}>Все ({x.lines.length})</button>
        {Object.entries(x.totals).filter(([, t]) => t.count).map(([k, t]) => <button key={k} className={`chip ${filter === k ? 'chip-on' : ''}`} aria-pressed={filter === k} onClick={() => setFilter(k)}>{x.labels[k]}: {t.count} · {money(t.amount)}</button>)}
      </div>
      {x.matched > 0 && can('payments.create') && (
        <div className="panel p-3 flex gap-3 items-center flex-wrap" style={{ borderColor: 'var(--paid)' }}>
          <span>⚡ Совпали с согласованными заявками: <b>{x.matched}</b> — ИНН поставщика и сумма те же.</span>
          <button className="btn btn-primary" disabled={posting} onClick={async () => {
            if (!await confirmDialog(`Провести ${x.matched} совпавших списаний? По каждому создастся платёж датой выписки, заявка закроется. Кто может подтверждать платежи — платёж подтвердится сразу.`)) return;
            setPosting(true);
            try { const r = await api<{ posted: number; approved: number; pending: number; total: string; failed: string[] }>('POST', `/bank/statements/${id}/post-matched`); setNote(`Проведено: ${r.posted} на ${money(r.total)} (подтверждено ${r.approved}${r.pending ? `, ждут подтверждения ${r.pending}` : ''})${r.failed.length ? `. Не удалось: ${r.failed.join('; ')}` : ''}`); done(); }
            catch (e) { setNote((e as Error).message); } finally { setPosting(false); }
          }}>Провести все совпавшие</button>
        </div>)}
      {note && <p role="status" className="text-sm">{note}</p>}
      {shown.length === 0 ? <p className="muted text-sm">{filter === 'UNMATCHED' ? 'Все списания выписки найдены в учёте.' : 'Нет строк.'}</p> : <ul>{shown.map((l) => <LineRow key={l.id} l={l} onDone={done} />)}</ul>}
      {(x.missing.payments.length > 0 || x.missing.sheet.length > 0) && (
        <section className="space-y-1">
          <h3 className="font-semibold">Есть в учёте, нет в выписке ({x.statement.periodFrom && d(x.statement.periodFrom)} — {x.statement.periodTo && d(x.statement.periodTo)})</h3>
          <p className="text-xs muted">Проверьте: оплата могла пройти с другого счёта или в другой день — или в учёт попала лишняя сумма.</p>
          <ul className="text-sm">
            {x.missing.payments.map((p) => <li key={p.id}>• {d(p.date)} · <Link className="underline" href={`/contracts/${p.contract.id}`}>{p.contract.number ?? 'договор'}</Link> · {p.supplier} — <b className="tabular-nums">{money(p.amount, p.currency)}</b> <span className="muted">(платёж приложения)</span></li>)}
            {x.missing.sheet.map((s) => <li key={s.id}>• {new Date(s.at).toLocaleDateString('ru-RU')} · {s.contractId ? <Link className="underline" href={`/contracts/${s.contractId}`}>{s.contractNo ?? 'договор'}</Link> : s.contractNo} · {s.supplier} — <b className="tabular-nums">+{money(s.delta, s.currency)}</b> <span className="muted">(прирост «Оплачено» в таблице)</span></li>)}
          </ul>
        </section>
      )}
    </div>
  );
}

export default function BankPage() {
  const { can } = useSession();
  const [items, setItems] = useState<St[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [cur, setCur] = useState('UZS');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const load = useCallback(() => api<{ items: St[] }>('GET', '/bank/statements').then((r) => { setItems(r.items); setOpen((o) => o ?? r.items[0]?.id ?? null); }).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load);
  const upload = async (file: File) => {
    setBusy(true); setError(''); setMsg('');
    try {
      const fd = new FormData(); fd.append('file', file); fd.append('currency', cur);
      const r = await api<{ id: string; lines: number; skippedIncoming: number; duplicates: number }>('POST', '/bank/statements', fd);
      setMsg(`Загружено списаний: ${r.lines}${r.duplicates ? `, из них уже были в других выписках: ${r.duplicates}` : ''}${r.skippedIncoming ? `; поступления пропущены: ${r.skippedIncoming}` : ''}.`);
      setOpen(r.id); await load();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  const remove = async (id: string) => {
    if (!await confirmDialog('Удалить выписку из сверки? Платежи, созданные по её строкам, останутся.')) return;
    await api('DELETE', `/bank/statements/${id}`); setOpen(null); load();
  };
  if (!can('reconciliation.view')) return <p role="alert" className="b-err">Недостаточно прав.</p>;
  return (
    <div className="space-y-4 max-w-5xl">
      <div>
        <h1 className="text-xl font-semibold">Сверка с банком</h1>
        <p className="muted">Загрузите выписку из банк-клиента (Excel). Каждое списание ищется в учёте: среди платежей приложения и приростов «Оплачено» в таблице. Видно, что оплачено в банке, но не учтено, и наоборот. Выписка сама ничего в учёте не меняет.</p>
      </div>
      {can('reconciliation.resolve') && (
        <section className="panel p-4 flex gap-3 items-center flex-wrap">
          <span className="text-sm">Валюта счёта:</span>
          {CURRENCIES.map((c) => <button key={c} type="button" className={`chip ${cur === c ? 'chip-on' : ''}`} aria-pressed={cur === c} onClick={() => setCur(c)}>{c}</button>)}
          <input ref={fileRef} type="file" accept=".xlsx" hidden aria-label="Файл выписки" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
          <button className="btn btn-primary" disabled={busy} onClick={() => fileRef.current?.click()}>{busy ? 'Загрузка…' : 'Загрузить выписку (.xlsx)'}</button>
          {msg && <span className="text-sm b-ok">{msg}</span>}
          {error && <span role="alert" className="text-sm b-err">{error}</span>}
        </section>
      )}
      {!items ? <p className="muted">Загрузка…</p> : items.length === 0 ? <p className="muted">Выписок пока нет.</p> : (
        <div className="space-y-3">
          {items.map((s) => (
            <section key={s.id} className="panel p-4 space-y-3">
              <div className="flex justify-between gap-3 flex-wrap items-center">
                <button className="text-left" onClick={() => setOpen(open === s.id ? null : s.id)} aria-expanded={open === s.id}>
                  <b>{s.filename}</b> <span className="muted text-sm">· {s.currency}{s.accountNo ? ` · счёт ${s.accountNo}` : ''}{s.periodFrom ? ` · ${d(s.periodFrom)} — ${d(s.periodTo!)}` : ''}</span>
                </button>
                <span className="text-xs flex gap-2 items-center">
                  {s.counts.UNMATCHED ? <span className="badge b-err">нет в учёте: {s.counts.UNMATCHED}</span> : <span className="badge b-ok">всё сверено</span>}
                  {can('reconciliation.resolve') && <button className="underline muted" onClick={() => remove(s.id)}>удалить</button>}
                </span>
              </div>
              {open === s.id && <Statement id={s.id} onChanged={load} />}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
