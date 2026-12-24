'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useLiveRefresh } from '@/lib/live';
import { SavedViews } from '@/lib/list-tools';
import { SupplierPeek } from '@/lib/peeks';
import { api, money } from '@/lib/api';
import { useSession } from '@/lib/session';
import { CURRENCIES, ExportLink, MobileFilters, PagerBar, qs, SearchField, usePageSize, Th, TotalsStrip } from '@/lib/ui';
import { confirmDialog } from '@/lib/dialogs';

export default function SuppliersPage() {
  const { can } = useSession();
  const [peek, setPeek] = useState<string | null>(null);
  const closePeek = useCallback(() => setPeek(null), []);
  const [tab, setTab] = useState<'list' | 'dups'>('list');
  const [f, setF] = useState({ q: '', status: 'ACTIVE', currency: '', executor: '', hasDebt: '', sort: 'name', dir: 'asc', page: 1 });
  const [data, setData] = useState<any>(null);
  const [dups, setDups] = useState<any[] | null>(null);
  const [error, setError] = useState('');
  const [newName, setNewName] = useState('');

  const [pageSize, setPageSize] = usePageSize('suppliers');
  const [tick, setTick] = useState(0);
  useLiveRefresh(() => setTick((t) => t + 1));
  const query = qs({ ...f, pageSize });
  const load = useCallback(() => {
    const t = setTimeout(() => api('GET', `/suppliers?${query}`).then(setData).catch((e) => setError(e.message)), 200);
    return () => clearTimeout(t);
  }, [query, tick]);
  useEffect(() => load(), [load]);
  const loadDups = useCallback(() => api<any[]>('GET', '/suppliers/suggestions').then(setDups).catch((e) => setError(e.message)), []);
  useEffect(() => { loadDups(); }, [loadDups]);

  const set = (p: Partial<typeof f>) => setF((s) => ({ ...s, page: 1, ...p }));
  const onSort = (field: string) => set({ sort: field, dir: f.sort === field && f.dir === 'asc' ? 'desc' : 'asc' });

  async function create() {
    setError('');
    try { const s = await api<{ id: string }>('POST', '/suppliers', { name: newName }); location.href = `/suppliers/${s.id}`; } catch (e) { setError((e as Error).message); }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div><h1 className="text-xl font-semibold">Контрагенты</h1><p className="muted">Суммы показаны отдельно по каждой валюте. Долг = сумма − оплачено.</p></div>
        <div className="flex gap-2 flex-wrap">
          {can('reports.export') && <ExportLink href={`/suppliers/export?${qs({ ...f, page: undefined })}`}>Экспорт в Excel</ExportLink>}
        </div>
      </div>
      {error && <p role="alert" className="b-err">{error}</p>}
      <nav className="flex gap-1">
        <button className="btn" style={tab === 'list' ? { background: 'var(--border)', fontWeight: 600 } : undefined} onClick={() => setTab('list')}>Справочник</button>
        <button className="btn" style={tab === 'dups' ? { background: 'var(--border)', fontWeight: 600 } : undefined} onClick={() => setTab('dups')}>Возможные дубликаты{dups ? ` (${dups.length})` : ''}</button>
      </nav>

      {tab === 'list' && (<>
        <SearchField placeholder="Поиск: название, ИНН или товар (например, краска)…" label="Поиск контрагентов" value={f.q} onChange={(v) => set({ q: v })} />
        <MobileFilters active={[f.currency, f.executor, f.hasDebt, f.status !== 'ACTIVE' ? 1 : ''].filter(Boolean).length}>
        <div className="flex gap-2 flex-wrap">
          <select className="input" value={f.status} onChange={(e) => set({ status: e.target.value })}><option value="ACTIVE">Активные</option><option value="ARCHIVED">Объединённые (архив)</option><option value="ALL">Все</option></select>
          <select className="input" value={f.currency} onChange={(e) => set({ currency: e.target.value })}><option value="">Все валюты</option>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select>
          <input className="input" placeholder="Исполнитель" value={f.executor} onChange={(e) => set({ executor: e.target.value })} />
          <select className="input" value={f.hasDebt} onChange={(e) => set({ hasDebt: e.target.value })}><option value="">Долг: любой</option><option value="true">Есть долг</option><option value="false">Нет долга</option></select>
        </div>
        {f.sort !== 'name' && f.sort !== 'contracts' && <p className="muted text-xs">Сортировка по суммам идёт по выбранной валюте ({f.currency || 'USD'}).</p>}
        <SavedViews storeKey="suppliers" current={f} onApply={(v) => setF(v as typeof f)} />
        <TotalsStrip totals={data?.totals ?? []} />
        </MobileFilters>
        {data && <PagerBar page={f.page} pageSize={pageSize} total={data.total} noun="контрагентов" onPage={(p) => setF({ ...f, page: p })} onPageSize={(n) => { setPageSize(n); setF({ ...f, page: 1 }); }} />}
        <div className="panel overflow-auto" style={{ maxHeight: '62vh' }}>
          <table className="tbl tbl-fit"><thead><tr>
            <Th label="Контрагент" field="name" sort={f.sort} dir={f.dir} onSort={onSort} /><Th label="Договоров" field="contracts" sort={f.sort} dir={f.dir} onSort={onSort} className="num" />
            <Th label="Сумма / оплачено" field="amount" sort={f.sort} dir={f.dir} onSort={onSort} className="num" />
            <Th label="Долг" field="debt" sort={f.sort} dir={f.dir} onSort={onSort} className="num" /><Th label="План" field="planned" sort={f.sort} dir={f.dir} onSort={onSort} className="num" /></tr></thead>
            <tbody>{data?.items.map((s: any) => (
              <tr key={s.id} className="row-link" aria-selected={peek === s.id} onClick={(e) => { if (!(e.target as HTMLElement).closest('a,button,input,select')) setPeek(s.id); }}>
                <td className="max-w-72"><Link className="underline" href={`/suppliers/${s.id}`} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); setPeek(s.id); }}>{s.name}</Link>{s.status === 'ARCHIVED' && <span className="badge b-mute ml-2">объединён</span>}{s.aliasCount > 1 && <span className="muted text-xs ml-2">{s.aliasCount} написаний</span>}
                  {s.goods?.length > 0 && <div className="muted text-xs mt-0.5 line-clamp-2" title={s.goods.join(' · ')}>{s.goods.join(' · ')}</div>}
                  {/* исполнители — под названием, а не отдельной колонкой: таблица помещается без прокрутки вбок */}
                  {s.executors.length > 0 && <div className="cell-sub m-hide-sub" title="Исполнители">👤 {s.executors.join(', ')}</div>}</td>
                <td className="num">{s.contracts}</td>
                <td className="nowrap">{s.byCurrency?.length ? <div className="space-y-1">{s.byCurrency.map((c: any) => (
                  <div key={c.currency} className="num"><div>{money(c.amount)} <span className="cur">{c.currency}</span></div><div className="cell-sub b-ok" style={{ marginTop: 0 }} title="Оплачено">опл. {money(c.paid)}</div></div>))}</div> : <span className="muted">—</span>}</td>
                <td className="nowrap"><Paired items={s.byCurrency} field="debt" tone="b-err" /></td><td className="nowrap"><Paired items={s.byCurrency} field="planned" tone="b-info" /></td></tr>))}
              {data?.items.length === 0 && <tr><td colSpan={5} className="muted">Ничего не найдено</td></tr>}</tbody></table>
        </div>
        {data && <PagerBar page={f.page} pageSize={pageSize} total={data.total} noun="контрагентов" onPage={(p) => setF({ ...f, page: p })} onPageSize={(n) => { setPageSize(n); setF({ ...f, page: 1 }); }} />}
        {can('suppliers.manage') && (
          <div className="panel p-3 flex gap-2 flex-wrap items-center"><span className="muted">Новый контрагент:</span>
            <input className="input w-80" placeholder="Название" value={newName} onChange={(e) => setNewName(e.target.value)} /><button className="btn" disabled={newName.trim().length < 2} onClick={create}>Создать</button></div>)}
      </>)}

      {tab === 'dups' && <Duplicates groups={dups} canMerge={can('suppliers.merge')} onDone={() => { loadDups(); load(); }} setError={setError} />}
      {peek && tab === 'list' && <SupplierPeek id={peek} onClose={closePeek} />}
    </div>
  );
}

function Duplicates({ groups, canMerge, onDone, setError }: { groups: any[] | null; canMerge: boolean; onDone: () => void; setError: (s: string) => void }) {
  const [target, setTarget] = useState<Record<number, string>>({});
  if (!groups) return <p className="muted">Загрузка…</p>;
  if (!groups.length) return <p className="muted">Похожих названий не найдено.</p>;
  async function merge(i: number, g: any) {
    const t = target[i] ?? g.suppliers[0].id;
    const sources = g.suppliers.filter((s: any) => s.id !== t);
    const tName = g.suppliers.find((s: any) => s.id === t).name;
    if (!await confirmDialog(`Объединить в «${tName}»:\n${sources.map((s: any) => '• ' + s.name).join('\n')}\n\nДоговоры и написания будут перенесены, исходные карточки уйдут в архив. Действие записывается в журнал аудита.`)) return;
    try { await api('POST', '/suppliers/merge', { targetId: t, sourceIds: sources.map((s: any) => s.id), confirm: true }); onDone(); } catch (e) { setError((e as Error).message); }
  }
  return (
    <div className="space-y-3">
      <p className="muted text-sm">Система только предлагает совпадения по сходству названий или одинаковому ИНН — похожие названия могут быть разными компаниями. Выберите, какая карточка останется основной.</p>
      {groups.map((g, i) => (
        <section key={i} className="panel p-3 space-y-2">
          <div className="muted text-xs">Причина: {g.reasons.join(', ') || 'сходство названий'}</div>
          {g.suppliers.map((s: any) => (
            <label key={s.id} className="flex gap-2 items-start">
              {canMerge && <input type="radio" name={`g${i}`} checked={(target[i] ?? g.suppliers[0].id) === s.id} onChange={() => setTarget({ ...target, [i]: s.id })} />}
              <span><Link className="underline" href={`/suppliers/${s.id}`}>{s.name}</Link> <span className="muted text-xs">{s.contracts} договоров{s.taxId ? `, ИНН ${s.taxId}` : ''}{s.aliases.length > 1 ? `, написаний: ${s.aliases.length}` : ''}</span></span>
            </label>))}
          {canMerge ? <button className="btn" onClick={() => merge(i, g)}>Объединить в выбранную</button> : <span className="muted text-xs">Объединение доступно ролям MANAGER и администраторам</span>}
        </section>))}
    </div>
  );
}

/** Значения по валютам в той же раскладке, что «Сумма / оплачено» (вторая строка пустая) — строки валют совпадают по высоте. */
function Paired({ items, field, tone }: { items: any[]; field: string; tone: string }) {
  if (!items?.length) return <span className="muted">—</span>;
  return <div className="space-y-1">{items.map((c) => (
    <div key={c.currency} className="num"><div className={Number(c[field]) ? tone : 'muted'}>{money(c[field])} <span className="cur">{c.currency}</span></div><div className="cell-sub" style={{ marginTop: 0 }} aria-hidden>&nbsp;</div></div>))}</div>;
}
