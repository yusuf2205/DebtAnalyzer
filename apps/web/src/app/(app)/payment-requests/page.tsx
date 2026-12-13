'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, money } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { useSession } from '@/lib/session';
import { ContractPicker, Modal, type PickedContract } from '@/lib/ui';
import { confirmDialog, promptDialog } from '@/lib/dialogs';

type Req = {
  id: string; contract: { id: string; number: string | null; status: string }; supplier: { id: string; name: string }; amount: string; currency: string; dueDate: string; comment: string | null; status: string;
  createdBy: { id: string; name: string | null }; decidedBy: { name: string | null } | null; rejectReason: string | null; paidNote: string | null; paymentId: string | null;
};
type Sum = { byCurrency: { currency: string; amount: string }[]; totalUzs: string; uzsComplete: boolean };
type Cal = { today: string; days: { date: string; items: Req[]; approved: Sum; all: Sum }[]; overdue: Sum & { items: Req[] }; totals: { approved: Sum; requested: Sum }; awaiting: number };

const ST: Record<string, [string, string]> = { REQUESTED: ['на согласовании', 'b-warn'], APPROVED: ['согласована', 'b-ok'], REJECTED: ['отклонена', 'b-err'], PAID: ['оплачена', ''], CANCELLED: ['отменена', ''] };
const byCur = (s: Sum) => (s.byCurrency.length ? s.byCurrency.map((x) => money(x.amount, x.currency)).join(' + ') : '—');
const ruDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'long', timeZone: 'UTC' });
const today = () => new Date().toISOString().slice(0, 10);

function NewRequest({ onDone, onClose }: { onDone: () => void; onClose: () => void }) {
  const [c, setC] = useState<PickedContract | null>(null);
  const [amount, setAmount] = useState('');
  const [due, setDue] = useState(today());
  const [comment, setComment] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setError('');
    try { await api('POST', '/payment-requests', { contractId: c!.id, amount: amount.replace(/\s/g, '').replace(',', '.'), dueDate: due, ...(comment.trim() ? { comment: comment.trim() } : {}) }); onDone(); onClose(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Modal title="Новая заявка на оплату" onClose={onClose}>
      <label className="block space-y-1"><span className="muted text-xs">Договор</span><ContractPicker value={c} onChange={setC} autoFocus /></label>
      {c?.debt && <p className="text-xs muted">Долг по договору: <button type="button" className="underline" onClick={() => setAmount(c.debt!)}>{money(c.debt, c.currency)}</button></p>}
      <div className="grid grid-cols-2 gap-2">
        <label className="block space-y-1"><span className="muted text-xs">Сумма{c ? `, ${c.currency}` : ''}</span><input className="input w-full tabular-nums" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" /></label>
        <label className="block space-y-1"><span className="muted text-xs">Оплатить до</span><input className="input w-full" type="date" min={today()} value={due} onChange={(e) => setDue(e.target.value)} /></label>
      </div>
      <label className="block space-y-1"><span className="muted text-xs">Комментарий (необязательно)</span><input className="input w-full" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="за что, условия, срочность" /></label>
      {error && <p role="alert" className="b-err text-sm">{error}</p>}
      <div className="flex justify-end gap-2"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={!c || !amount || busy} onClick={save}>{busy ? 'Сохранение…' : 'Отправить на согласование'}</button></div>
    </Modal>
  );
}

function ReqRow({ r, onDone }: { r: Req; onDone: () => void }) {
  const { can, me } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (path: string, body?: unknown) => {
    setBusy(true); setError('');
    try { await api('POST', `/payment-requests/${r.id}/${path}`, body); onDone(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const reject = async () => { const reason = await promptDialog('Причина отклонения:'); if (reason) act('reject', { reason }); };
  const paid = async () => { const note = await promptDialog('Оплачено. Чем (номер платёжки, «видно в таблице» и т. п.):', 'оплачено'); if (note) act('paid', { note }); };
  const mine = me?.id === r.createdBy.id;
  const [label, tone] = ST[r.status] ?? [r.status, ''];
  return (
    <li className="py-2 border-b last:border-b-0 text-sm" style={{ borderColor: 'var(--border)' }}>
      <div className="flex justify-between gap-3 flex-wrap">
        <span className="min-w-0"><Link className="underline font-semibold" href={`/contracts/${r.contract.id}`}>{r.contract.number ?? 'договор'}</Link><span className="muted"> · {r.supplier.name}</span></span>
        <span className="tabular-nums font-semibold whitespace-nowrap">{money(r.amount, r.currency)}</span>
      </div>
      <div className="flex justify-between gap-3 flex-wrap text-xs">
        <span><span className={`badge ${tone}`}>{label}</span> <span className="muted">до {new Date(`${r.dueDate}T00:00:00Z`).toLocaleDateString('ru-RU', { timeZone: 'UTC' })} · заявил {r.createdBy.name}{r.decidedBy ? ` · решение: ${r.decidedBy.name}` : ''}</span></span>
        {r.comment && <span className="muted">{r.comment}</span>}
      </div>
      {r.rejectReason && <div className="text-xs b-err">Отклонена: {r.rejectReason}</div>}
      {r.paidNote && <div className="text-xs muted">Оплата: {r.paidNote}</div>}
      <div className="flex gap-2 flex-wrap mt-1">
        {r.status === 'REQUESTED' && can('payments.approve') && (!mine || me?.role === 'SUPER_ADMIN') && <button className="btn btn-primary" style={{ padding: '2px 10px' }} disabled={busy} onClick={() => act('approve')}>Согласовать</button>}
        {['REQUESTED', 'APPROVED'].includes(r.status) && can('payments.approve') && <button className="btn" style={{ padding: '2px 10px' }} disabled={busy} onClick={reject}>Отклонить</button>}
        {r.status === 'APPROVED' && can('payments.create') && <button className="btn" style={{ padding: '2px 10px' }} disabled={busy} onClick={paid}>Оплачено</button>}
        {['REQUESTED', 'APPROVED', 'REJECTED'].includes(r.status) && (mine || can('payments.approve')) && <button className="btn" style={{ padding: '2px 10px' }} disabled={busy} onClick={async () => await confirmDialog('Отменить заявку?') && act('cancel')}>Отменить</button>}
        {error && <span role="alert" className="b-err text-xs">{error}</span>}
      </div>
    </li>
  );
}

export default function PaymentRequestsPage() {
  const { can } = useSession();
  const [cal, setCal] = useState<Cal | null>(null);
  const [days, setDays] = useState(30);
  const [all, setAll] = useState<Req[] | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    api<Cal>('GET', `/payment-requests/calendar?days=${days}`).then((r) => { setCal(r); setError(''); }).catch((e) => setError(e.message));
    if (showAll) api<{ items: Req[] }>('GET', '/payment-requests?limit=300').then((r) => setAll(r.items)).catch(() => {});
  }, [days, showAll]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load);
  if (!can('payments.view')) return <p role="alert" className="b-err">Недостаточно прав.</p>;
  const busyDays = cal?.days.filter((d) => d.items.length) ?? [];

  return (
    <div className="space-y-4 max-w-5xl">
      <div className="flex justify-between gap-3 flex-wrap items-start">
        <div>
          <h1 className="text-xl font-semibold">Заявки на оплату</h1>
          <p className="muted">Платёжный календарь: что и когда нужно оплатить. Менеджер создаёт заявку, финансист согласует, после оплаты заявка закрывается. На долг заявка не влияет — только платёж.</p>
        </div>
        {can('payments.create') && <button className="btn btn-primary" onClick={() => setAdding(true)}>+ Заявка</button>}
      </div>
      {error && <p role="alert" className="b-err">{error}</p>}
      {!cal ? <p className="muted">Загрузка…</p> : (<>
        <div className="grid sm:grid-cols-3 gap-3">
          <div className="panel p-3"><div className="muted text-xs">Согласовано к оплате ({days} дн.)</div><div className="font-semibold tabular-nums">{byCur(cal.totals.approved)}</div>{cal.totals.approved.byCurrency.length > 0 && <div className="text-xs muted">≈ {money(cal.totals.approved.totalUzs)} UZS{cal.totals.approved.uzsComplete ? '' : ' (нет курса для части валют)'}</div>}</div>
          <div className="panel p-3"><div className="muted text-xs">Ждут согласования</div><div className="font-semibold">{cal.awaiting}</div><div className="text-xs muted tabular-nums">{byCur(cal.totals.requested)}</div></div>
          <div className="panel p-3" style={cal.overdue.items.length ? { borderColor: 'var(--danger, #c0392b)' } : undefined}><div className="muted text-xs">Дата прошла, не оплачено</div><div className={`font-semibold ${cal.overdue.items.length ? 'b-err' : ''}`}>{cal.overdue.items.length}</div><div className="text-xs muted tabular-nums">{byCur(cal.overdue)}</div></div>
        </div>
        {cal.overdue.items.length > 0 && (
          <section className="panel p-4"><h2 className="font-semibold b-err">Просрочено</h2><ul>{cal.overdue.items.map((r) => <ReqRow key={r.id} r={r} onDone={load} />)}</ul></section>
        )}
        <section className="panel p-4 space-y-2">
          <div className="flex justify-between items-center gap-2 flex-wrap">
            <h2 className="font-semibold">Календарь</h2>
            <div className="flex gap-1">{[7, 30, 90].map((n) => <button key={n} className={`chip ${days === n ? 'chip-on' : ''}`} aria-pressed={days === n} onClick={() => setDays(n)}>{n} дн.</button>)}</div>
          </div>
          {busyDays.length === 0 ? <p className="muted text-sm">На ближайшие {days} дн. заявок нет.</p> : busyDays.map((d) => (
            <div key={d.date} className="pt-2">
              <div className="flex justify-between gap-2 flex-wrap text-sm border-b pb-1" style={{ borderColor: 'var(--border)' }}>
                <b>{d.date === cal.today ? 'Сегодня, ' : ''}{ruDay(d.date)}</b>
                <span className="tabular-nums">{byCur(d.all)}{d.all.byCurrency.length > 0 && <span className="muted"> ≈ {money(d.all.totalUzs)} UZS</span>}</span>
              </div>
              <ul>{d.items.map((r) => <ReqRow key={r.id} r={r} onDone={load} />)}</ul>
            </div>
          ))}
        </section>
        <section className="panel p-4 space-y-2">
          <label className="text-sm flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} style={{ accentColor: 'var(--accent)' }} />Все заявки (включая оплаченные, отклонённые и отменённые)</label>
          {showAll && (all ? <ul>{all.map((r) => <ReqRow key={r.id} r={r} onDone={load} />)}</ul> : <p className="muted text-sm">Загрузка…</p>)}
        </section>
      </>)}
      {adding && <NewRequest onDone={load} onClose={() => setAdding(false)} />}
    </div>
  );
}
