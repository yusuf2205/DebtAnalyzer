'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, money } from '@/lib/api';
import { Change } from '@/lib/contract-items';
import { useLiveRefresh } from '@/lib/live';
import { SearchField } from '@/lib/ui';

type P = { price: string; date: string; supplier: string; contractId: string };
type Item = { key: string; name: string; unit: string | null; currency: string; purchases: number; suppliers: number; last: P; prev: P | null; min: P; max: P; change: number | null };
const ru = (d: string) => d.split('-').reverse().join('.');

function Detail({ k, onBack }: { k: string; onBack: () => void }) {
  const [d, setD] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => { api('GET', `/prices/item?key=${encodeURIComponent(k)}`).then(setD).catch((e) => setError(e.message)); }, [k]);
  if (error) return <div className="space-y-3"><button className="btn" onClick={onBack}>← Все товары</button><p role="alert" className="b-err">{error}</p></div>;
  if (!d) return <p className="muted">Загрузка…</p>;
  const spread = Number(d.min.price) > 0 ? Math.round(((Number(d.max.price) - Number(d.min.price)) / Number(d.min.price)) * 100) : 0;
  return (
    <div className="space-y-4">
      <button className="btn" onClick={onBack}>← Все товары</button>
      <div><h1 className="text-xl font-semibold">{d.name}{d.unit ? <span className="muted text-base"> · за {d.unit}</span> : null}</h1>
        <p className="muted">Покупок: <b>{d.purchases}</b> · поставщиков: <b>{d.suppliers.length}</b></p></div>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="panel p-3"><div className="muted text-xs">Последняя цена</div><div className="text-lg font-semibold num">{money(d.last.price)} {d.currency}</div><div className="text-xs">{d.last.supplier}, {ru(d.last.date)} <Change v={d.change} /></div></div>
        <div className="panel p-3"><div className="muted text-xs">Самая низкая</div><div className="text-lg font-semibold num" style={{ color: 'var(--paid)' }}>{money(d.min.price)} {d.currency}</div><div className="text-xs">{d.min.supplier}, {ru(d.min.date)}</div></div>
        <div className="panel p-3"><div className="muted text-xs">Самая высокая</div><div className="text-lg font-semibold num" style={{ color: spread > 0 ? 'var(--debt)' : undefined }}>{money(d.max.price)} {d.currency}</div><div className="text-xs">{d.max.supplier}, {ru(d.max.date)}{spread > 0 ? ` · разброс ${spread}%` : ''}</div></div>
      </div>
      <section className="panel overflow-auto" aria-label="Цены поставщиков">
        <h2 className="font-semibold p-3 pb-0">Поставщики — от дешёвого</h2>
        <table className="tbl tbl-fit"><thead><tr><th>Поставщик</th><th className="num">Последняя цена</th><th className="num">Минимальная</th><th className="num">Покупок</th></tr></thead>
          <tbody>{d.suppliers.map((s: any) => <tr key={s.id}><td><Link className="underline" href={`/suppliers/${s.id}`}>{s.name}</Link></td><td className="num whitespace-nowrap">{money(s.lastPrice)} {s.currency}<div className="muted text-xs">{ru(s.lastDate)}</div></td><td className="num whitespace-nowrap">{money(s.minPrice)}</td><td className="num">{s.purchases}</td></tr>)}</tbody></table>
      </section>
      <section className="panel overflow-auto" aria-label="Все покупки">
        <h2 className="font-semibold p-3 pb-0">Все покупки — сначала новые</h2>
        <table className="tbl tbl-fit"><thead><tr><th>Дата</th><th>Поставщик · договор</th><th className="num">Кол-во</th><th className="num">Цена</th><th>К прошлой</th></tr></thead>
          <tbody>{d.rows.map((r: any) => (
            <tr key={r.id}><td className="whitespace-nowrap">{ru(r.date)}</td><td className="max-w-72">{r.supplier.name}<div className="text-xs"><Link className="underline" href={`/contracts/${r.contract.id}`}>№{r.contract.number ?? '—'}</Link>{r.name !== d.name && <span className="muted"> · {r.name}</span>}</div></td>
              <td className="num whitespace-nowrap">{r.qty ? `${Number(r.qty).toLocaleString('ru-RU')} ${r.unit ?? ''}` : '—'}</td><td className="num whitespace-nowrap">{money(r.price)} {r.currency}</td><td><Change v={r.change} /></td></tr>
          ))}</tbody></table>
      </section>
    </div>
  );
}

/** История цен по товару: по каким ценам и у кого покупали (строки товаров в договорах). */
export default function PricesPage() {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [data, setData] = useState<{ total: number; items: Item[] } | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useLiveRefresh(() => setTick((t) => t + 1));
  useEffect(() => { const p = new URLSearchParams(window.location.search); setQ(p.get('q') ?? ''); setOpen(p.get('key')); }, []);
  const show = useCallback((key: string | null) => {
    setOpen(key);
    const u = new URL(window.location.href);
    if (key) u.searchParams.set('key', key); else u.searchParams.delete('key');
    window.history.replaceState(null, '', u); window.scrollTo(0, 0);
  }, []);
  useEffect(() => {
    const t = setTimeout(() => api('GET', `/prices?limit=100${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''}`).then(setData).catch((e) => setError(e.message)), 200);
    return () => clearTimeout(t);
  }, [q, tick]);

  if (open) return <Detail k={open} onBack={() => show(null)} />;
  return (
    <div className="space-y-4">
      <div><h1 className="text-xl font-semibold">История цен</h1><p className="muted">По каким ценам и у кого покупали товар. Цены — из таблицы товаров в договорах: читаются из файла договора, можно добавить вручную в карточке договора («Товары и цены»).</p></div>
      {error && <p role="alert" className="b-err">{error}</p>}
      <SearchField autoFocus placeholder="Товар, например кабель или цемент…" label="Поиск товара" value={q} onChange={(v) => { setQ(v); const u = new URL(window.location.href); if (v) u.searchParams.set('q', v); else u.searchParams.delete('q'); window.history.replaceState(null, '', u); }} />
      {data && <p className="muted text-sm">{q.trim() ? `Найдено товаров: ${data.total}` : `Товаров с ценами: ${data.total}`}</p>}
      {data && !data.items.length && <p className="panel p-4 muted">{q.trim() ? `По «${q}» цен нет.` : 'Цен пока нет: загрузите договор со спецификацией (таблицей товаров) или добавьте товары в карточке договора.'}</p>}
      {data && data.items.length > 0 && (
        <div className="panel overflow-auto">
          <table className="tbl tbl-fit"><thead><tr><th>Товар</th><th className="num">Последняя цена</th><th className="num">Мин. · макс.</th><th className="num">Покупок</th></tr></thead>
            <tbody>{data.items.map((i) => (
              <tr key={i.key} className="row-link" onClick={() => show(i.key)}>
                <td className="max-w-80"><button className="underline text-left" onClick={() => show(i.key)}>{i.name}</button>{i.unit && <span className="muted text-xs"> · {i.unit}</span>}</td>
                <td className="num whitespace-nowrap">{money(i.last.price)} {i.currency} <Change v={i.change} /><div className="muted text-xs">{i.last.supplier}, {ru(i.last.date)}</div></td>
                <td className="num whitespace-nowrap text-sm">{i.purchases > 1 ? <>{money(i.min.price)} · {money(i.max.price)}</> : <span className="muted">—</span>}</td>
                <td className="num">{i.purchases}<div className="muted text-xs">поставщиков: {i.suppliers}</div></td>
              </tr>
            ))}</tbody></table>
        </div>
      )}
    </div>
  );
}
