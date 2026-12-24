'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { api, money } from '@/lib/api';
import { useSession } from '@/lib/session';
import { SavedViews } from '@/lib/list-tools';
import { useLiveRefresh } from '@/lib/live';
import { PeriodPanel } from '@/lib/period';
import { PaymentPeek } from '@/lib/peeks';
import { CURRENCIES, ExportLink, MobileFilters, PAY_KIND, PAY_STATUS, PayBadge, PagerBar, qs, SearchField, usePageSize } from '@/lib/ui';

export default function Page() { return <Suspense fallback={<p className="muted">Загрузка…</p>}><Payments /></Suspense>; }

function Payments() {
  const { can } = useSession();
  const sp = useSearchParams();
  const [f, setF] = useState({ status: sp.get('status') ?? '', kind: '', currency: '', q: '', from: '', to: '', contractId: sp.get('contractId') ?? '', supplierId: sp.get('supplierId') ?? '', page: 1 });
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const [peek, setPeek] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useLiveRefresh(() => setTick((t) => t + 1));
  const closePeek = useCallback(() => setPeek(null), []);
  const [pageSize, setPageSize] = usePageSize('payments');
  const query = qs({ ...f, pageSize });
  useEffect(() => {
    const t = setTimeout(() => api('GET', `/payments?${query}`).then(setData).catch((e) => setError(e.message)), 200);
    return () => clearTimeout(t);
  }, [query, tick]);
  const set = (p: Partial<typeof f>) => setF((s) => ({ ...s, page: 1, ...p }));
  const pending = data?.byStatus?.PENDING ?? 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div><h1 className="text-xl font-semibold">Платежи</h1><p className="muted">Фактические оплаты. В долг засчитываются только подтверждённые платежи.</p></div>
        <div className="flex gap-2">
          {can('reports.export') && <ExportLink href={`/payments/export?${qs({ ...f, page: undefined })}`}>Экспорт в Excel</ExportLink>}
          {can('payments.create') && <Link className="btn btn-primary" href="/payments/new">Новый платёж</Link>}
        </div>
      </div>
      <PeriodPanel />
      {error && <p role="alert" className="b-err">{error}</p>}
      <nav className="flex gap-1 flex-wrap">
        <button className="btn" style={!f.status ? { background: 'var(--border)', fontWeight: 600 } : undefined} onClick={() => set({ status: '' })}>Все</button>
        <button className="btn" style={f.status === 'PENDING' ? { background: 'var(--border)', fontWeight: 600 } : undefined} onClick={() => set({ status: 'PENDING' })}>Ожидают подтверждения{pending ? <span className="badge b-warn ml-2">{pending}</span> : null}</button>
      </nav>
      <SearchField placeholder="Поиск: договор, поставщик, документ, транзакция…" label="Поиск платежей" value={f.q} onChange={(v) => set({ q: v })} />
      <MobileFilters active={[f.status, f.kind, f.currency, f.from, f.to, f.contractId || f.supplierId].filter(Boolean).length}>
      <div className="flex gap-2 flex-wrap">
        <select className="input" value={f.status} onChange={(e) => set({ status: e.target.value })}><option value="">Все статусы</option>{Object.entries(PAY_STATUS).map(([k, v]) => <option key={k} value={k}>{v[0]}</option>)}</select>
        <select className="input" value={f.kind} onChange={(e) => set({ kind: e.target.value })}><option value="">Все типы</option>{Object.entries(PAY_KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <select className="input" value={f.currency} onChange={(e) => set({ currency: e.target.value })}><option value="">Все валюты</option>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select>
        <label className="flex items-center gap-1 muted text-xs">с<input className="input" type="date" value={f.from} onChange={(e) => set({ from: e.target.value })} /></label>
        <label className="flex items-center gap-1 muted text-xs">по<input className="input" type="date" value={f.to} onChange={(e) => set({ to: e.target.value })} /></label>
        {(f.contractId || f.supplierId) && <button className="btn" onClick={() => set({ contractId: '', supplierId: '' })}>Сбросить фильтр по договору/контрагенту ✕</button>}
      </div>
      <SavedViews storeKey="payments" current={f} onApply={(v) => setF(v as typeof f)} />
      {data?.totals?.length > 0 && (
        <div className="panel overflow-x-auto"><table className="tbl"><thead><tr><th>Валюта</th><th className="num">Подтверждено (чистая оплата)</th><th className="num">Ожидает подтверждения</th></tr></thead>
          <tbody>{data.totals.map((t: any) => <tr key={t.currency}><td><b>{t.currency}</b></td><td className="num b-ok">{money(t.approvedNet)}</td><td className="num b-warn">{Number(t.pending) ? money(t.pending) : '—'}</td></tr>)}</tbody></table></div>)}
      </MobileFilters>
      <div className="panel overflow-auto" style={{ maxHeight: '62vh' }}>
        {/* 5 колонок вместо 10: второстепенное — второй строкой, таблица помещается без прокрутки вбок */}
        <table className="tbl tbl-fit"><thead><tr><th>Дата</th><th>Контрагент / договор</th><th className="num">Сумма</th><th>Статус</th><th>Документ / транзакция</th></tr></thead>
          <tbody>{data?.items.map((p: any) => (
            <tr key={p.id} className="row-link" aria-selected={peek === p.id} onClick={(e) => { if (!(e.target as HTMLElement).closest('a,button,input,select')) setPeek(p.id); }}>
              <td><Link className="underline" href={`/payments/${p.id}`} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); setPeek(p.id); }}>{new Date(p.paymentDate).toLocaleDateString('ru-RU')}</Link>
                {p.createdBy.name && <div className="cell-sub m-hide-sub" title="Создал">👤 {p.createdBy.name}</div>}</td>
              <td className="max-w-80"><Link className="font-medium" href={`/suppliers/${p.supplier.id}`}>{p.supplier.name}</Link>
                <div className="cell-sub"><Link className="underline" href={`/contracts/${p.contract.id}`} title={p.contract.number ?? ''}>{p.contract.number ?? 'договор'}</Link></div></td>
              <td className="num nowrap"><div className={p.kind === 'PAYMENT' ? 'b-ok' : 'b-err'}>{p.kind === 'PAYMENT' ? '' : '−'}{money(p.amount)} <span className="cur">{p.currency}</span></div>
                <div className="cell-sub" style={{ justifyContent: 'flex-end' }}>{PAY_KIND[p.kind]}</div></td>
              <td><PayBadge status={p.status} />{p.reversedByPaymentId && <span className="badge b-mute ml-1">сторнирован</span>}{p.reflectedInOpening && <span className="badge b-info ml-1">в остатке</span>}</td>
              <td className="text-xs max-w-64"><div className="flex flex-wrap gap-1.5 items-center">{[p.bankDocument, p.transactionNo].filter(Boolean).join(' / ') || <span className="muted">—</span>}
                {p.documentCount > 0 && <span className="badge b-info" title="Приложено документов">📎 {p.documentCount}</span>}</div></td></tr>))}
            {data?.items.length === 0 && <tr><td colSpan={5} className="muted">Платежей нет</td></tr>}</tbody></table>
      </div>
      {data && <PagerBar page={f.page} pageSize={pageSize} total={data.total} noun="платежей" onPage={(p) => setF({ ...f, page: p })} onPageSize={(n) => { setPageSize(n); setF({ ...f, page: 1 }); }} />}
      {peek && <PaymentPeek id={peek} onClose={closePeek} onChanged={() => setTick((t) => t + 1)} />}
    </div>
  );
}
