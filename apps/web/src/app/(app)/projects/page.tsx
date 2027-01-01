'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, money } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { SearchField } from '@/lib/ui';

type Money = { currency: string; amount: string; paid: string; debt: string; contracts: number };
type Item = { name: string; contracts: number; suppliers: number; totals: Money[] };
const ru = (d: string | null) => (d ? d.split('-').reverse().join('.') : '—');

/** Суммы по валютам: «закуплено / ушло денег / долг» — по каждой валюте своя строка. */
function Sums({ totals, big }: { totals: Money[]; big?: boolean }) {
  return (
    <div className={big ? 'grid gap-3 sm:grid-cols-3' : 'space-y-0.5'}>
      {big ? (<>
        <div className="panel p-3"><div className="muted text-xs">Закуплено (сумма договоров)</div>{totals.map((t) => <div key={t.currency} className="text-lg font-semibold num">{money(t.amount)} {t.currency}</div>)}</div>
        <div className="panel p-3"><div className="muted text-xs">Ушло денег (оплачено)</div>{totals.map((t) => <div key={t.currency} className="text-lg font-semibold num" style={{ color: 'var(--paid)' }}>{money(t.paid)} {t.currency}</div>)}</div>
        <div className="panel p-3"><div className="muted text-xs">Осталось оплатить (долг)</div>{totals.map((t) => <div key={t.currency} className="text-lg font-semibold num" style={Number(t.debt) > 0 ? { color: 'var(--debt)' } : undefined}>{money(t.debt)} {t.currency}</div>)}</div>
      </>) : totals.map((t) => (
        <div key={t.currency} className="num text-sm whitespace-nowrap">{money(t.amount)} · <span style={{ color: 'var(--paid)' }}>оплачено {money(t.paid)}</span>{Number(t.debt) > 0 && <> · <span style={{ color: 'var(--debt)' }}>долг {money(t.debt)}</span></>} {t.currency}</div>
      ))}
    </div>
  );
}

function Detail({ name, onBack }: { name: string; onBack: () => void }) {
  const [d, setD] = useState<any>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useLiveRefresh(() => setTick((t) => t + 1));
  useEffect(() => { api('GET', `/projects/detail?name=${encodeURIComponent(name)}`).then(setD).catch((e) => setError(e.message)); }, [name, tick]);
  if (error) return <div className="space-y-3"><button className="btn" onClick={onBack}>← Все проекты</button><p role="alert" className="b-err">{error}</p></div>;
  if (!d) return <p className="muted">Загрузка…</p>;
  return (
    <div className="space-y-4">
      <button className="btn" onClick={onBack}>← Все проекты и заказы</button>
      <div>
        <h1 className="text-xl font-semibold">Заказ / проект: {d.name}</h1>
        <p className="muted">
          Договоров: <b>{d.contractsCount}</b> · поставщиков: <b>{d.suppliers.length}</b> · товар получен: <b>{d.delivered}</b> из {d.contractsCount}
          {d.period.from && <> · договоры с {ru(d.period.from)} по {ru(d.period.to)}</>}
          {d.period.payments > 0 && <> · оплат: {d.period.payments} (с {ru(d.period.firstPayment)} по {ru(d.period.lastPayment)})</>}
          {d.executors.length > 0 && <> · исполнитель: {d.executors.join(', ')}</>}
        </p>
      </div>
      <Sums totals={d.totals} big />

      <section className="panel overflow-auto" aria-label="Поставщики заказа">
        <h2 className="font-semibold p-3 pb-0">С кем работали</h2>
        <table className="tbl tbl-fit"><thead><tr><th>Поставщик</th><th className="num">Договоров</th><th className="num">Сумма · оплачено · долг</th></tr></thead>
          <tbody>{d.suppliers.map((s: any) => (
            <tr key={s.id}><td><Link className="underline" href={`/suppliers/${s.id}`}>{s.name}</Link>{s.taxId && <div className="muted text-xs">ИНН {s.taxId}</div>}</td><td className="num">{s.contracts}</td><td className="num"><Sums totals={s.totals} /></td></tr>
          ))}</tbody></table>
      </section>

      <section className="panel overflow-auto" aria-label="Договоры заказа">
        <h2 className="font-semibold p-3 pb-0">Договоры</h2>
        <table className="tbl tbl-fit"><thead><tr><th>Договор</th><th>Поставщик · товар</th><th className="num">Сумма</th><th className="num">Оплачено</th><th className="num">Долг</th><th>Поставка</th></tr></thead>
          <tbody>{d.contracts.map((c: any) => (
            <tr key={c.id}>
              <td className="max-w-56"><Link className="underline" href={`/contracts/${c.id}`}>{c.number || 'Без номера'}</Link><div className="muted text-xs">{ru(c.date)}{c.status !== 'ACTIVE' ? ' · в архиве' : ''}</div></td>
              <td className="max-w-72">{c.supplier.name}{c.goods && <div className="muted text-xs line-clamp-2">{c.goods}</div>}</td>
              <td className="num whitespace-nowrap">{money(c.amount)} {c.currency}</td>
              <td className="num whitespace-nowrap" style={{ color: 'var(--paid)' }}>{money(c.paid)}</td>
              <td className="num whitespace-nowrap" style={Number(c.debt) > 0 ? { color: 'var(--debt)' } : undefined}>{money(c.debt)}</td>
              <td className="text-xs">{c.deliveredAt ? `📦 ${new Date(c.deliveredAt).toLocaleDateString('ru-RU')}` : <span className="muted">—</span>}</td>
            </tr>
          ))}</tbody></table>
      </section>

      {d.memos.length > 0 && (
        <section className="panel overflow-auto" aria-label="Служебные записки заказа">
          <h2 className="font-semibold p-3 pb-0">Служебные записки</h2>
          <table className="tbl tbl-fit"><thead><tr><th>Записка</th><th>Договор</th><th className="num">Сумма</th></tr></thead>
            <tbody>{d.memos.map((m: any) => (
              <tr key={m.id}><td><Link className="underline" href={`/memos?q=${encodeURIComponent(m.number)}`}>{m.number}</Link> от {ru(m.date)}{m.status === 'CANCELLED' && <span className="badge b-mute ml-2">отменена</span>}</td><td>№{m.contract ?? '—'} · {m.supplier}</td><td className="num whitespace-nowrap">{money(m.amount)} {m.currency}</td></tr>
            ))}</tbody></table>
        </section>
      )}
    </div>
  );
}

/**
 * Проекты и заказы («№ Заказа/Проект» у договоров). Поиск по номеру заказа: какие договоры, с кем работали,
 * сколько закуплено и сколько денег ушло.
 */
export default function ProjectsPage() {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [data, setData] = useState<{ total: number; items: Item[] } | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useLiveRefresh(() => setTick((t) => t + 1));
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    setQ(p.get('q') ?? ''); setOpen(p.get('name'));
  }, []);
  const show = useCallback((name: string | null) => {
    setOpen(name);
    const u = new URL(window.location.href);
    if (name) u.searchParams.set('name', name); else u.searchParams.delete('name');
    window.history.replaceState(null, '', u);
    window.scrollTo(0, 0);
  }, []);
  useEffect(() => {
    const t = setTimeout(() => api('GET', `/projects?limit=200${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''}`).then(setData).catch((e) => setError(e.message)), 200);
    return () => clearTimeout(t);
  }, [q, tick]);

  if (open) return <Detail name={open} onBack={() => show(null)} />;
  return (
    <div className="space-y-4">
      <div><h1 className="text-xl font-semibold">Проекты и заказы</h1><p className="muted">По полю «№ Заказа/Проект» договора: введите номер заказа (например 10260534) или название проекта — покажу договоры, поставщиков, сколько закуплено и сколько денег ушло.</p></div>
      {error && <p role="alert" className="b-err">{error}</p>}
      <SearchField autoFocus placeholder="Номер заказа или проект, например 10260534…" label="Поиск проекта или заказа" value={q} onChange={(v) => { setQ(v); const u = new URL(window.location.href); if (v) u.searchParams.set('q', v); else u.searchParams.delete('q'); window.history.replaceState(null, '', u); }} />
      {data && <p className="muted text-sm">{q.trim() ? `Найдено: ${data.total}` : `Всего проектов и заказов: ${data.total}`}</p>}
      {data && !data.items.length && <p className="panel p-4 muted">{q.trim() ? `По «${q}» ничего не найдено. Номер заказа берётся из поля «№ Заказа/Проект» договора.` : 'У договоров не заполнено «№ Заказа/Проект».'}</p>}
      <div className="panel overflow-auto">
        <table className="tbl tbl-fit"><thead><tr><th>Заказ / проект</th><th className="num">Договоров</th><th className="num">Поставщиков</th><th className="num">Закуплено · оплачено · долг</th></tr></thead>
          <tbody>{data?.items.map((p) => (
            <tr key={p.name} className="row-link" onClick={() => show(p.name)}>
              <td className="max-w-72"><button className="underline text-left" onClick={() => show(p.name)}>{p.name}</button></td>
              <td className="num">{p.contracts}</td><td className="num">{p.suppliers}</td><td className="num"><Sums totals={p.totals} /></td>
            </tr>
          ))}</tbody></table>
      </div>
    </div>
  );
}
