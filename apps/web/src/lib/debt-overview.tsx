'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, money } from '@/lib/api';
import { ContractEditor } from '@/lib/contract-form';
import { Icon } from '@/lib/icons';
import { useLiveRefresh } from '@/lib/live';
import { useSession } from '@/lib/session';
import { compact, SearchField } from '@/lib/ui';

const CUR_COLOR: Record<string, string> = { USD: '#8a3550', RUB: '#e07b39', UZS: '#d4901f', EUR: '#d9534f' };
const usd = (v: string | number | null | undefined) => (v === null || v === undefined ? '—' : `$${Number(v).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const usdShort = (v: string | null | undefined) => (v === null || v === undefined ? '—' : `$${compact(Number(v))}`);
const SORTS = [
  { v: 'debtUsd:desc', l: 'Сначала крупный долг (USD)' }, { v: 'debtUsd:asc', l: 'Сначала небольшой долг (USD)' },
  { v: 'amount:desc', l: 'Сначала крупная сумма' }, { v: 'created:desc', l: 'Сначала новые' }, { v: 'supplier:asc', l: 'По контрагенту (А–Я)' },
];
const STATUS: Record<string, [string, string]> = { UNPAID: ['Не оплачен', 'b-err'], PARTIAL: ['Есть долг', 'b-warn'], PAID: ['Оплачен', 'b-ok'], OVERPAID: ['Переплата', 'b-info'] };

/**
 * Обзор задолженности (как лист «Расчёт»): итог в USD, разбивка по валютам с пересчётом, а ниже — таблица договоров
 * с поиском, фильтром по валюте и сортировкой «сначала крупный долг». Нажатие на валюту фильтрует таблицу.
 */
export function DebtOverview({ d }: { d: any }) {
  const { can } = useSession();
  const [cur, setCur] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState(SORTS[0]!.v);
  const [limit, setLimit] = useState(20);
  const [rows, setRows] = useState<any>(null);
  const [edit, setEdit] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  // Свёрнут по умолчанию; выбор запоминается в браузере
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(localStorage.getItem('pf.debtOverview') === 'open'); }, []);
  const toggle = (o: boolean) => { setOpen(o); localStorage.setItem('pf.debtOverview', o ? 'open' : 'closed'); };
  useLiveRefresh(() => setTick((t) => t + 1));
  useEffect(() => {
    if (!open) return;
    const [s, dir] = sort.split(':');
    const t = setTimeout(() => api('GET', `/contracts?status=ACTIVE&state=OPEN&sort=${s}&dir=${dir}&pageSize=${limit}${cur ? `&currency=${cur}` : ''}${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''}`).then(setRows).catch(() => {}), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [cur, q, sort, limit, tick, open]);

  const k = d.kpi, byCur: any[] = k.byCurrency;
  const maxUsd = Math.max(1, ...byCur.map((c) => Number(c.usd?.debt ?? 0)));
  return (
    <details className="panel p-4 debt-ov" open={open} onToggle={(e) => { const o = (e.currentTarget as HTMLDetailsElement).open; if (o !== open) toggle(o); }}>
      <summary className="font-semibold">Обзор задолженности в USD и договоры с долгом {d.kpi.totalUsd.debt != null && <span className="muted font-normal text-sm">· долг {usd(d.kpi.totalUsd.debt)}</span>}</summary>
      {open && (
    <section className="space-y-4 mt-4" aria-label="Обзор задолженности">
      <div className="grid lg:grid-cols-2 gap-4">
        <div className="panel p-5 flex flex-col gap-4">
          <div className="flex justify-between items-start"><span className="muted text-xs font-semibold tracking-wider">ИТОГОВАЯ ЗАДОЛЖЕННОСТЬ (В ПЕРЕСЧЁТЕ НА USD)</span><Icon name="payments" size={17} /></div>
          <div className="text-4xl font-semibold tabular-nums" style={{ color: 'var(--debt)' }} title={d.rates.note ?? undefined}>{usd(k.totalUsd.debt)}{!d.rates.usdComplete && <span className="text-sm muted">*</span>}</div>
          <div className="grid grid-cols-3 gap-3 pt-3" style={{ borderTop: '1px solid var(--border)' }}>
            <div><div className="muted text-xs">СУММА</div><b className="tabular-nums">{usdShort(k.totalUsd.amount)}</b></div>
            <div><div className="muted text-xs">ОПЛАЧЕНО (USD)</div><b className="tabular-nums" style={{ color: 'var(--paid)' }}>{usdShort(k.totalUsd.paid)}</b></div>
            <div><div className="text-xs" style={{ color: 'var(--debt)' }}>ДОЛГ (USD)</div><b className="tabular-nums" style={{ color: 'var(--debt)' }}>{usdShort(k.totalUsd.debt)}</b></div>
          </div>
          <div className="flex-1" />
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1.5 text-sm pt-3" style={{ borderTop: '1px solid var(--border)' }}>
            <Link href="/contracts?state=CLOSED" className="flex items-center gap-1.5 whitespace-nowrap"><Icon name="check" size={15} /> Оплачено полностью: <b>{k.paidFull}</b></Link>
            <Link href="/contracts?state=OPEN" className="flex items-center gap-1.5 whitespace-nowrap" style={{ color: 'var(--debt)' }}>! С задолженностью: <b>{k.withDebt}</b></Link>
          </div>
          {!d.rates.usdComplete && <p className="muted text-xs">* {d.rates.note}</p>}
        </div>
        <div className="panel p-5 space-y-3">
          <div><h2 className="font-semibold text-lg">Задолженность по валютам и в пересчёте на USD</h2><p className="muted text-xs">Нажмите на валюту, чтобы отфильтровать договоры в таблице ниже</p></div>
          {byCur.filter((c) => Number(c.debt) > 0).map((c) => (
            <button key={c.currency} type="button" className="panel w-full text-left px-4 py-3 space-y-2" aria-pressed={cur === c.currency}
              style={cur === c.currency ? { borderColor: CUR_COLOR[c.currency] } : undefined} onClick={() => setCur(cur === c.currency ? '' : c.currency)}>
              <div className="flex justify-between items-center gap-2 flex-wrap">
                <span className="flex items-center gap-2 font-semibold"><i className="inline-block w-2.5 h-2.5 rounded-full" style={{ background: CUR_COLOR[c.currency] }} />{c.currency}</span>
                <span className="text-sm tabular-nums"><span className="muted">{money(c.debt)} {c.currency}</span> <b className="ml-2">{usd(c.usd?.debt)}</b></span>
              </div>
              <div className="h-2 rounded-full" style={{ background: 'var(--panel-2)' }}><div className="h-2 rounded-full" style={{ width: `${Math.max(2, (Number(c.usd?.debt ?? 0) / maxUsd) * 100)}%`, background: CUR_COLOR[c.currency] }} /></div>
            </button>))}
        </div>
      </div>

      <SearchField placeholder="Поиск: договор, контрагент, товар…" label="Поиск договоров с долгом" value={q} onChange={setQ} />
      <div className="flex gap-2 items-center flex-wrap">
        <button type="button" className={`chip ${cur === '' ? 'chip-on' : ''}`} onClick={() => setCur('')}>Все валюты</button>
        {byCur.map((c) => <button key={c.currency} type="button" className={`chip ${cur === c.currency ? 'chip-on' : ''}`} onClick={() => setCur(c.currency)}><i className="inline-block w-2 h-2 rounded-full" style={{ background: CUR_COLOR[c.currency] }} />{c.currency}</button>)}
        <span className="flex-1" />
        <select className="input" aria-label="Сортировка" value={sort} onChange={(e) => setSort(e.target.value)}>{SORTS.map((s) => <option key={s.v} value={s.v}>{s.l}</option>)}</select>
      </div>
      <div className="panel overflow-auto">
        <table className="tbl"><thead><tr><th>Проект / контракт</th><th>Контрагент / товар</th><th className="num">Сумма</th><th className="num">Оплачено</th><th className="num">Остаток (долг)</th><th>График</th><th>Статус</th><th>Действия</th></tr></thead>
          <tbody>{rows?.items.map((c: any) => (
            <tr key={c.id}>
              <td className="max-w-72"><b className="block truncate">{c.project ?? '—'}</b><Link className="muted text-xs underline" href={`/contracts/${c.id}`}>{c.number ?? 'без номера'}</Link></td>
              <td className="max-w-64 m-stack"><b className="block truncate">{c.supplier.name}</b><span className="muted text-xs block">{c.goods ?? ''}</span></td>
              <td className="num whitespace-nowrap">{money(c.amount)} {c.currency}</td>
              <td className="num whitespace-nowrap">{money(c.paid)} {c.currency}</td>
              <td className="num whitespace-nowrap" style={{ color: 'var(--debt)' }}>{money(c.debt)} {c.currency}</td>
              <td>{c.planCount ? <Link href={`/contracts/${c.id}`} className="badge b-info" title="Плановых платежей по неделям">📅 {c.planCount} плат.</Link> : <span className="muted">—</span>}</td>
              <td><span className={`badge ${STATUS[c.state]?.[1] ?? ''}`}>{STATUS[c.state]?.[0] ?? c.state}</span></td>
              <td className="whitespace-nowrap">{can('contracts.manage') && <button className="btn" style={{ padding: '2px 10px' }} onClick={() => setEdit(c.id)} aria-label={`Редактировать ${c.number ?? ''}`}>✎</button>}{' '}
                <Link className="btn" style={{ padding: '2px 10px' }} href={`/contracts/${c.id}`}>Открыть</Link></td>
            </tr>))}
            {rows && !rows.items.length && <tr><td colSpan={8} className="muted">Договоров с долгом не найдено</td></tr>}</tbody></table>
      </div>
      {rows && rows.total > rows.items.length && <button className="btn" onClick={() => setLimit(limit + 30)}>Показать ещё ({rows.total - rows.items.length})</button>}
      {edit && <ContractEditor id={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); setTick((t) => t + 1); }} />}
    </section>)}
    </details>
  );
}
