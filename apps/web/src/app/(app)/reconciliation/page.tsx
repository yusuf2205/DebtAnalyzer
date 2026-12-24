'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useLiveRefresh } from '@/lib/live';
import { api, ApiError, money } from '@/lib/api';
import { useSession } from '@/lib/session';
import { PAY_KIND, PayBadge, StateBadge, SupplierPicker } from '@/lib/ui';
import { confirmDialog, promptDialog } from '@/lib/dialogs';

const ST: Record<string, [string, string]> = { PENDING: ['Ожидает проверки', 'b-warn'], MATCHED: ['Сопоставлено', 'b-info'], CONFIRMED: ['Подтверждено', 'b-ok'], REJECTED: ['Отклонено', 'b-mute'] };
const FIELD: Record<string, string> = { openingPaid: 'Оплачено (историческое)', amount: 'Сумма договора', currency: 'Валюта' };

export default function Page() { return <Suspense fallback={<p className="muted">Загрузка…</p>}><ReconciliationPage /></Suspense>; }

function ReconciliationPage() {
  const sp = useSearchParams();
  const router = useRouter();
  const [supplier, setSupplierState] = useState<{ id: string; name: string } | null>(() => (sp.get('supplierId') ? { id: sp.get('supplierId')!, name: sp.get('supplier') ?? 'Контрагент' } : null));
  const setSupplier = (v: { id: string; name: string } | null) => {
    setSupplierState(v);
    router.replace(v ? `/reconciliation?supplierId=${v.id}&supplier=${encodeURIComponent(v.name)}` : '/reconciliation', { scroll: false });
  };
  const [tab, setTab] = useState<'open' | 'closed' | 'dups'>('open');
  const [stats, setStats] = useState<any>(null);
  const [items, setItems] = useState<any[] | null>(null);
  const [dups, setDups] = useState<any[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api('GET', '/reconciliation/stats').then(setStats).catch((e) => setError(e.message));
    if (tab === 'dups') api<any[]>('GET', '/reconciliation/duplicates').then(setDups).catch((e) => setError(e.message));
    else api('GET', `/reconciliation?open=${tab === 'open'}&pageSize=100${supplier ? `&supplierId=${supplier.id}` : ''}`).then((r) => setItems(r.items)).catch((e) => setError(e.message));
  }, [tab, supplier]);
  useEffect(() => { setItems(null); load(); }, [load]);
  useLiveRefresh(load);

  const open = (stats?.byStatus?.PENDING ?? 0) + (stats?.byStatus?.MATCHED ?? 0);
  const Tab = ({ k, label }: { k: typeof tab; label: string }) => <button className="btn" style={tab === k ? { background: 'var(--border)', fontWeight: 600 } : undefined} onClick={() => setTab(k)}>{label}</button>;

  return (
    <div className="space-y-4 max-w-6xl">
      <div><h1 className="text-xl font-semibold">Сверка</h1>
        <p className="muted">Расхождения между исходной таблицей и платежами приложения. Ничего не применяется автоматически: каждое решение принимает человек и пишется в журнал.</p></div>
      {error && <p role="alert" className="b-err">{error}</p>}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="panel p-3"><div className="muted text-xs">Открытые расхождения</div><div className={`text-lg font-semibold ${open ? 'b-warn' : ''}`}>{open}</div></div>
        <div className="panel p-3"><div className="muted text-xs">Платежей ждут подтверждения</div><div className="text-lg font-semibold"><Link className={stats?.pendingPayments ? 'b-warn' : ''} href="/payments?status=PENDING">{stats?.pendingPayments ?? 0}</Link></div></div>
        <div className="panel p-3"><div className="muted text-xs">Возможные дубликаты платежей</div><div className={`text-lg font-semibold ${stats?.duplicateGroups ? 'b-err' : ''}`}>{stats?.duplicateGroups ?? 0}</div></div>
        <div className="panel p-3"><div className="muted text-xs">Решено (подтв. / откл.)</div><div className="text-lg font-semibold">{stats?.byStatus?.CONFIRMED ?? 0} / {stats?.byStatus?.REJECTED ?? 0}</div></div>
      </div>
      <section className="panel p-3 space-y-2">
        <div className="flex gap-2 items-center flex-wrap"><span className="font-semibold">Контрагент:</span><SupplierPicker value={supplier} onChange={setSupplier} />
          <span className="muted text-xs">{supplier ? 'Расхождения ниже — только по этому контрагенту.' : 'Найдите контрагента по названию, чтобы увидеть все его оплаты и расхождения только по нему.'}</span></div>
        {supplier && <SupplierPayments id={supplier.id} onName={(name) => { if (supplier.name !== name) setSupplier({ id: supplier.id, name }); }} />}
      </section>
      <nav className="flex gap-1 flex-wrap"><Tab k="open" label="Расхождения с источником" /><Tab k="closed" label="Решённые" /><Tab k="dups" label="Возможные дубликаты платежей" /></nav>

      {tab !== 'dups' && (items === null ? <p className="muted">Загрузка…</p> : items.length === 0 ? <p className="muted">{tab === 'open' ? 'Открытых расхождений нет.' : 'Решённых задач пока нет.'}</p> :
        <div className="space-y-3">{items.map((t) => <Task key={t.id} t={t} onDone={load} />)}</div>)}

      {tab === 'dups' && (dups === null ? <p className="muted">Загрузка…</p> : dups.length === 0 ? <p className="muted">Дубликатов не найдено.</p> :
        <div className="space-y-3">{dups.map((g, i) => (
          <section key={i} className="panel p-3 space-y-1"><div className="muted text-xs">Причина: {g.reason}. Если это ошибка — сторнируйте лишний платёж на его странице.</div>
            {g.payments.map((p: any) => <div key={p.id} className="text-sm"><Link className="underline" href={`/payments/${p.id}`}>{p.paymentDate}</Link> · {PAY_KIND[p.kind]} {money(p.amount, p.currency)} · {p.supplier.name} · {p.contract.number} · {p.status === 'PENDING' ? 'ожидает' : 'подтверждён'}{p.transactionNo ? ` · ${p.transactionNo}` : ''}</div>)}</section>))}</div>)}
    </div>
  );
}

/** Все оплаты контрагента: по каждому договору «Оплачено» из таблицы и платежи приложения (все статусы), с итогами по валютам. */
function SupplierPayments({ id, onName }: { id: string; onName: (name: string) => void }) {
  const [s, setS] = useState<any>(null);
  const [pays, setPays] = useState<any>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    setError('');
    api('GET', `/suppliers/${id}`).then((r) => { setS(r); onName(r.name); }).catch((e) => setError(e.message));
    api('GET', `/payments?supplierId=${id}&pageSize=500`).then(setPays).catch((e) => setError(e.message));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setS(null); setPays(null); load(); }, [load]);
  useLiveRefresh(load);
  if (error) return <p role="alert" className="b-err text-sm">{error}</p>;
  if (!s || !pays) return <p className="muted text-sm">Загрузка…</p>;
  const contracts = s.contracts.filter((c: any) => c.status === 'ACTIVE');
  return (
    <div className="space-y-3">
      <div className="flex gap-3 flex-wrap items-center text-sm">
        <Link className="underline font-semibold" href={`/suppliers/${id}`}>{s.name}</Link>
        <Link className="underline" href={`/suppliers/${id}/statement`}>Акт сверки</Link>
        <Link className="underline" href={`/payments?supplierId=${id}`}>Платежи с фильтрами →</Link>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">{(s.totals ?? []).map((t: any) => (
        <div key={t.currency} className="panel p-2 text-sm"><div className="muted text-xs">{t.currency} · договоров {t.contracts ?? ''}</div>
          Сумма <b>{money(t.amount)}</b> · оплачено <b className="b-ok">{money(t.paid)}</b> · долг <b className="b-err">{money(t.debt)}</b></div>))}</div>

      <div>
        <h3 className="font-semibold text-sm mb-1">Оплачено по договорам ({contracts.length})</h3>
        <div className="panel overflow-auto" style={{ maxHeight: '40vh' }}>
          <table className="tbl text-sm"><thead><tr><th>Договор</th><th>Вал.</th><th className="num">Сумма</th><th className="num">Оплачено по таблице</th><th className="num">Платежи приложения</th><th className="num">Долг</th><th>Состояние</th></tr></thead>
            <tbody>{contracts.map((c: any) => (
              <tr key={c.id}><td className="max-w-72"><Link className="underline" href={`/contracts/${c.id}`}>{c.number ?? '—'}</Link></td><td>{c.currency}</td>
                <td className="num">{money(c.amount)}</td><td className="num b-ok">{money(c.openingPaid)}</td><td className="num b-ok">{Number(c.newPaid) ? money(c.newPaid) : '—'}</td>
                <td className="num b-err">{Number(c.debt) ? money(c.debt) : '—'}</td><td><StateBadge state={c.state} /></td></tr>))}
              {contracts.length === 0 && <tr><td colSpan={7} className="muted">Активных договоров нет</td></tr>}</tbody></table>
        </div>
      </div>

      <div>
        <h3 className="font-semibold text-sm mb-1">Платежи приложения ({pays.total})</h3>
        {pays.totals?.length > 0 && <p className="text-xs muted mb-1">{pays.totals.map((t: any) => `${t.currency}: подтверждено ${money(t.approvedNet)}${Number(t.pending) ? `, ждёт подтверждения ${money(t.pending)}` : ''}`).join(' · ')}</p>}
        <div className="panel overflow-auto" style={{ maxHeight: '40vh' }}>
          <table className="tbl text-sm"><thead><tr><th>Дата</th><th>Договор</th><th>Тип</th><th className="num">Сумма</th><th>Статус</th><th>Документ / транзакция</th></tr></thead>
            <tbody>{pays.items.map((p: any) => (
              <tr key={p.id}><td><Link className="underline" href={`/payments/${p.id}`}>{new Date(p.paymentDate).toLocaleDateString('ru-RU')}</Link></td>
                <td className="max-w-64 truncate"><Link href={`/contracts/${p.contract.id}`}>{p.contract.number ?? '—'}</Link></td><td>{PAY_KIND[p.kind]}</td>
                <td className={`num ${p.kind === 'PAYMENT' ? 'b-ok' : 'b-err'}`}>{money(p.amount, p.currency)}</td><td><PayBadge status={p.status} /></td>
                <td className="max-w-56 truncate">{[p.bankDocument, p.transactionNo].filter(Boolean).join(' / ') || '—'}</td></tr>))}
              {pays.items.length === 0 && <tr><td colSpan={6} className="muted">Платежей в приложении нет — оплата есть только в таблице (колонка «Оплачено»)</td></tr>}</tbody></table>
        </div>
        {pays.total > pays.items.length && <p className="muted text-xs">Показаны последние {pays.items.length} из {pays.total} — все на странице <Link className="underline" href={`/payments?supplierId=${id}`}>Платежи</Link>.</p>}
      </div>
    </div>
  );
}

function Task({ t, onDone }: { t: any; onDone: () => void }) {
  const { can } = useSession();
  const closed = t.status === 'CONFIRMED' || t.status === 'REJECTED';
  const [sel, setSel] = useState<string[]>(() => (t.resolution?.paymentIds?.length ? t.resolution.paymentIds : t.suggestedPaymentIds ?? []));
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const st = ST[t.status];
  const c = t.contract;
  const delta = t.delta !== null ? Number(t.delta) : null;
  const picked = t.candidates.filter((p: any) => sel.includes(p.id)).reduce((a: number, p: any) => a + Number(p.amount), 0);
  const diff = delta !== null && delta > 0 ? delta - picked : delta;

  const run = async (fn: () => Promise<any>) => { setBusy(true); setError(''); try { await fn(); onDone(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  const confirmTask = async () => {
    setBusy(true); setError('');
    try { await api('POST', `/reconciliation/${t.id}/confirm`, { paymentIds: sel, note: note || undefined }); onDone(); }
    catch (e) {
      if (e instanceof ApiError && e.code === 'RECON_DIFFERENCE') {
        if (await confirmDialog(`${e.message}\n\nПринять расхождение и применить данные источника?`)) { try { await api('POST', `/reconciliation/${t.id}/confirm`, { paymentIds: sel, note: note || undefined, acceptDifference: true }); onDone(); } catch (e2) { setError((e2 as Error).message); } }
      } else setError((e as Error).message);
    } finally { setBusy(false); }
  };

  return (
    <section className="panel p-4 space-y-3" style={!closed ? { borderColor: 'var(--pending)' } : undefined}>
      <div className="flex justify-between gap-2 flex-wrap">
        <div>{c ? <><Link className="underline font-semibold" href={`/contracts/${c.id}`}>{c.number}</Link> <span className="muted">· <Link href={`/suppliers/${c.supplier.id}`}>{c.supplier.name}</Link></span></> : 'Договор не найден'}
          <div className="muted text-xs">Источник: строка {t.sourceRow ?? '—'} · {new Date(t.createdAt).toLocaleString('ru-RU')}</div></div>
        <span className={`badge ${st[1]} self-start`}>{st[0]}</span>
      </div>
      <table className="tbl"><thead><tr><th>Поле</th><th className="num">В приложении</th><th className="num">В источнике</th></tr></thead>
        <tbody>{t.changes.map((x: any, i: number) => <tr key={i}><td>{FIELD[x.field] ?? x.field}</td>
          <td className="num">{x.field === 'openingPaid' && c ? money(c.openingPaid) : x.from ?? '—'}</td><td className="num"><b>{x.field === 'currency' ? x.to : money(x.to)}</b></td></tr>)}</tbody></table>

      {!closed && delta !== null && (<>
        {delta > 0 ? <>
          <div className="text-sm">В источнике оплачено больше на <b>{money(delta)} {c?.currency}</b>. Отметьте платежи приложения, которые уже входят в это значение — они не будут вычтены из долга повторно:</div>
          {t.candidates.length === 0 ? <p className="muted text-sm">Подтверждённых платежей приложения по этому договору нет — прирост будет принят как историческая оплата.</p> :
            <div className="space-y-1">{t.candidates.map((p: any) => (
              <label key={p.id} className="flex gap-2 items-center text-sm"><input type="checkbox" disabled={!can('reconciliation.resolve')} checked={sel.includes(p.id)} onChange={(e) => setSel(e.target.checked ? [...sel, p.id] : sel.filter((x) => x !== p.id))} />
                <Link className="underline" href={`/payments/${p.id}`}>{p.paymentDate}</Link> {money(p.amount, c?.currency)} {[p.bankDocument, p.transactionNo].filter(Boolean).join(' / ')}</label>))}
              {t.suggestedPaymentIds && <p className="text-xs b-ok">Найдено точное совпадение по сумме — платежи отмечены автоматически.</p>}</div>}
          <div className="text-sm">Сопоставлено: <b>{money(picked)}</b> · неопознанный остаток: <b className={diff ? 'b-warn' : 'b-ok'}>{money(diff ?? 0)}</b>{picked > delta ? <b className="b-err"> — больше прироста: это двойной учёт</b> : null}</div></>
          : <div className="text-sm b-warn">Источник <b>уменьшил</b> «Оплачено» на {money(Math.abs(delta))} {c?.currency}. Применение уменьшит оплату договора и увеличит долг.</div>}
        {can('reconciliation.resolve') && <input className="input w-full" placeholder="Примечание (необязательно)" value={note} onChange={(e) => setNote(e.target.value)} />}
        {error && <p role="alert" className="b-err text-sm">{error}</p>}
        {can('reconciliation.resolve') ? (
          <div className="flex gap-2 flex-wrap">
            <button className="btn" disabled={busy || picked > delta} onClick={() => run(() => api('POST', `/reconciliation/${t.id}/match`, { paymentIds: sel, note: note || undefined }))}>Сопоставить (сохранить выбор)</button>
            <button className="btn btn-primary" disabled={busy || (delta > 0 && picked > delta)} onClick={confirmTask}>Подтвердить и применить</button>
            <button className="btn" disabled={busy} onClick={async () => { const r = await promptDialog('Причина отклонения (данные приложения останутся без изменений):'); if (r && r.trim().length >= 3) run(() => api('POST', `/reconciliation/${t.id}/reject`, { reason: r.trim() })); }}>Отклонить</button>
          </div>) : <p className="muted text-xs">Решения принимают пользователи с правом сверки (FINANCE, администраторы).</p>}
      </>)}
      {!closed && delta === null && (<div className="space-y-2">
        <p className="text-sm">Изменилась сумма или валюта договора в источнике.</p>
        {error && <p role="alert" className="b-err text-sm">{error}</p>}
        {can('reconciliation.resolve') && <div className="flex gap-2"><button className="btn btn-primary" disabled={busy} onClick={confirmTask}>Подтвердить и применить</button>
          <button className="btn" disabled={busy} onClick={async () => { const r = await promptDialog('Причина отклонения:'); if (r && r.trim().length >= 3) run(() => api('POST', `/reconciliation/${t.id}/reject`, { reason: r.trim() })); }}>Отклонить</button></div>}</div>)}
      {closed && <p className="text-sm muted">{t.status === 'CONFIRMED' ? `Применено ${t.resolvedBy?.name ?? ''}: сопоставлено ${money(t.resolution?.matchedAmount)}${t.resolution?.acceptedDifference ? `, принято расхождение ${money(t.resolution.difference)}` : ''}` : `Отклонено ${t.resolvedBy?.name ?? ''}: ${t.resolution?.reason ?? ''}`}{t.resolution?.note ? ` — ${t.resolution.note}` : ''}</p>}
    </section>
  );
}
