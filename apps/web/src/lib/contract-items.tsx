'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, money } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';

type Cmp = { price: string; date: string; supplier: string; contractId: string };
type Item = { id: string; name: string; key: string; unit: string | null; qty: string | null; price: string; amount: string | null; currency: string; source: string; purchases: number; prev: (Cmp & { change: number | null }) | null; best: Cmp | null };
const ru = (d: string) => d.split('-').reverse().join('.');

/** Изменение цены к прошлой покупке: ▲ дороже — красным, ▼ дешевле — зелёным. */
export function Change({ v }: { v: number | null | undefined }) {
  if (v === null || v === undefined) return null;
  if (v === 0) return <span className="muted text-xs">= как раньше</span>;
  return <span className="text-xs font-medium" style={{ color: v > 0 ? 'var(--debt)' : 'var(--paid)' }}>{v > 0 ? `▲ +${v}%` : `▼ ${v}%`}</span>;
}

/** Товары договора (строки спецификации) и сравнение цены с прошлыми покупками того же товара. */
export function ItemsBlock({ contractId, currency, manage }: { contractId: string; currency: string; manage: boolean }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: '', unit: 'шт', qty: '', price: '' });
  const load = useCallback(() => api<{ items: Item[] }>('GET', `/contracts/${contractId}/items`).then((r) => setItems(r.items)).catch((e) => setError(e.message)), [contractId]);
  useEffect(() => { void load(); }, [load]);
  if (!items) return null;
  const add = async (e: FormEvent) => {
    e.preventDefault(); setError('');
    try { await api('POST', `/contracts/${contractId}/items`, { name: f.name, unit: f.unit || undefined, qty: f.qty || undefined, price: f.price }); setF({ name: '', unit: 'шт', qty: '', price: '' }); setAdding(false); await load(); }
    catch (err) { setError((err as Error).message); }
  };
  const del = async (i: Item) => {
    if (!await confirmDialog(`Убрать «${i.name}» из товаров договора?`)) return;
    try { await api('DELETE', `/contracts/${contractId}/items/${i.id}`); await load(); } catch (err) { setError((err as Error).message); }
  };
  if (!items.length && !manage) return null;
  return (
    <section className="panel p-4 space-y-2" aria-label="Товары">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h2 className="font-semibold">Товары и цены{items.length ? ` (${items.length})` : ''}</h2>
        {manage && <button className="btn btn-sm" onClick={() => setAdding((v) => !v)}>{adding ? 'Отмена' : '+ Товар'}</button>}
      </div>
      {!items.length && <p className="muted text-sm">Товаров нет: таблица с ценами не найдена в файле договора. Добавьте вручную — цены попадут в «Историю цен».</p>}
      {items.length > 0 && (
        <div className="overflow-auto">
          <table className="tbl tbl-fit"><thead><tr><th>Товар</th><th className="num">Кол-во</th><th className="num">Цена</th><th>Раньше покупали</th>{manage && <th />}</tr></thead>
            <tbody>{items.map((i) => (
              <tr key={i.id}>
                <td className="max-w-72"><Link className="underline" href={`/prices?key=${encodeURIComponent(i.key)}`}>{i.name}</Link>{i.purchases > 1 && <span className="muted text-xs ml-1">· покупок: {i.purchases}</span>}</td>
                <td className="num whitespace-nowrap">{i.qty ? `${Number(i.qty).toLocaleString('ru-RU')} ${i.unit ?? ''}` : '—'}</td>
                <td className="num whitespace-nowrap">{money(i.price)} {i.currency}</td>
                <td className="text-xs">
                  {i.prev ? <div>{money(i.prev.price)} — <Link className="underline" href={`/contracts/${i.prev.contractId}`}>{i.prev.supplier}</Link>, {ru(i.prev.date)} <Change v={i.prev.change} /></div> : <span className="muted">первая покупка</span>}
                  {i.best && <div className="b-warn mt-0.5">дешевле было: {money(i.best.price)} у {i.best.supplier} ({ru(i.best.date)})</div>}
                </td>
                {manage && <td><button className="btn btn-sm" aria-label={`Убрать ${i.name}`} onClick={() => del(i)}>✕</button></td>}
              </tr>
            ))}</tbody></table>
        </div>
      )}
      {adding && (
        <form onSubmit={add} className="flex gap-2 flex-wrap items-end">
          <label className="flex-1 min-w-48"><span className="muted text-xs">Товар</span><input className="input w-full" required minLength={2} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Кабель ВВГ 3х2,5" /></label>
          <label className="w-20"><span className="muted text-xs">Ед.</span><input className="input w-full" value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} /></label>
          <label className="w-24"><span className="muted text-xs">Кол-во</span><input className="input w-full" inputMode="decimal" value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} /></label>
          <label className="w-36"><span className="muted text-xs">Цена, {currency}</span><input className="input w-full" inputMode="decimal" required value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} /></label>
          <button className="btn btn-primary">Добавить</button>
        </form>
      )}
      {error && <p role="alert" className="b-err text-sm">{error}</p>}
    </section>
  );
}
