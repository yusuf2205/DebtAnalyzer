'use client';
import { MoneyInput } from '@/lib/money-input';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, money } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { useSession } from '@/lib/session';
import { ContractPicker, Modal, type PickedContract } from '@/lib/ui';
import { Icon } from '@/lib/icons';
import { confirmDialog, promptDialog } from '@/lib/dialogs';

type Req = {
  id: string; contract: { id: string; number: string | null; status: string; amount?: string; paid?: string; debt?: string }; supplier: { id: string; name: string }; amount: string; currency: string; dueDate: string; comment: string | null; status: string;
  createdBy: { id: string; name: string | null }; decidedBy: { name: string | null } | null; rejectReason: string | null; paidNote: string | null; paymentId: string | null;
  paidAmount?: string; payState?: 'NONE' | 'PARTIAL' | 'PAID';
};
type Sum = { byCurrency: { currency: string; amount: string }[]; totalUzs: string; uzsComplete: boolean };
type Cal = { today: string; days: { date: string; items: Req[]; approved: Sum; all: Sum }[]; overdue: Sum & { items: Req[] }; totals: { approved: Sum; requested: Sum }; awaiting: number };

const ST: Record<string, [string, string]> = { REQUESTED: ['на согласовании', 'b-warn'], APPROVED: ['согласована', 'b-ok'], REJECTED: ['отклонена', 'b-err'], PAID: ['оплачена', ''], CANCELLED: ['отменена', ''] };
const byCur = (s: Sum) => (s.byCurrency.length ? s.byCurrency.map((x) => money(x.amount, x.currency)).join(' + ') : '—');
const ruDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'long', timeZone: 'UTC' });
const today = () => new Date().toISOString().slice(0, 10);
const addDay = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);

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
        <label className="block space-y-1"><span className="muted text-xs">Сумма{c ? `, ${c.currency}` : ''}</span><MoneyInput className="input w-full" value={amount} onChange={setAmount} placeholder="0" /></label>
        <label className="block space-y-1"><span className="muted text-xs">Оплатить до</span><input className="input w-full" type="date" min={today()} value={due} onChange={(e) => setDue(e.target.value)} /></label>
      </div>
      <label className="block space-y-1"><span className="muted text-xs">Комментарий (необязательно)</span><input className="input w-full" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="за что, условия, срочность" /></label>
      {error && <p role="alert" className="b-err text-sm">{error}</p>}
      <div className="flex justify-end gap-2"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={!c || !amount || busy} onClick={save}>{busy ? 'Сохранение…' : 'Отправить на согласование'}</button></div>
    </Modal>
  );
}

/** «Служебная записка АЮ-1004 (строка 2): 100 % оплата (Полная)» → номер записки, строка и условие оплаты. */
function memoOf(comment: string | null) {
  const m = comment ? /^Служебная записка\s+(\S+?)(?:\s+\(строка\s+(\d+)\))?:\s*(.+)$/.exec(comment.trim()) : null;
  return m ? { no: m[1]!, line: m[2] ? Number(m[2]) : null, terms: m[3]!.trim() } : null;
}
const fmtDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400_000);
const plural = (n: number, one: string, few: string, many: string) => { const m10 = n % 10, m100 = n % 100; return `${n} ${m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many}`; };

function ReqRow({ r, onDone, today: todayIso }: { r: Req; onDone: () => void; today: string }) {
  const { can, me } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (path: string, body?: unknown) => {
    setBusy(true); setError('');
    try { await api('POST', `/payment-requests/${r.id}/${path}`, body); onDone(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const reject = async () => { const reason = await promptDialog('Причина отклонения:'); if (reason) act('reject', { reason }); };
  const paid = async () => { const note = await promptDialog('Оплачено. Будет создан платёж на сумму заявки сегодняшней датой — он сразу войдёт в «Оплачено» (если нужно второе подтверждение — появится в «Платежах»). Чем оплачено (номер платёжки и т. п.):', 'оплачено'); if (note) act('paid', { note }); };
  const mine = me?.id === r.createdBy.id;
  const [label, tone] = ST[r.status] ?? [r.status, ''];
  const open = r.status === 'REQUESTED' || r.status === 'APPROVED';
  const late = open ? daysBetween(r.dueDate, todayIso) : 0;   // > 0 — дата прошла
  const due = !open ? `до ${fmtDate(r.dueDate)}` : late > 0 ? `просрочена на ${plural(late, 'день', 'дня', 'дней')}` : late === 0 ? 'оплатить сегодня' : late === -1 ? 'оплатить завтра' : `через ${plural(-late, 'день', 'дня', 'дней')}`;
  const memo = memoOf(r.comment);
  const c = r.contract;
  const amount = Number(c.amount ?? 0), paidSum = Number(c.paid ?? 0), debt = Number(c.debt ?? 0), req = Number(r.amount);
  const after = Math.max(0, debt - req);
  const pct = (x: number) => (amount > 0 ? Math.max(0, Math.min(100, (x / amount) * 100)) : 0);
  const state = r.status === 'APPROVED' && late > 0 ? 'late' : r.status === 'APPROVED' ? 'ok' : r.status === 'REQUESTED' ? 'wait' : r.status === 'REJECTED' ? 'bad' : 'done';
  const canApprove = r.status === 'REQUESTED' && can('payments.approve') && (!mine || me?.role === 'SUPER_ADMIN');
  const canReject = open && can('payments.approve');
  const canPaid = r.status === 'APPROVED' && can('payments.create');
  const canCancel = ['REQUESTED', 'APPROVED', 'REJECTED'].includes(r.status) && (mine || can('payments.approve'));
  return (
    <li className={`req-card req-${state}`}>
      <div className="req-head">
        <div className="min-w-0">
          <Link className="req-supplier" href={`/suppliers/${r.supplier.id}`}>{r.supplier.name}</Link>
          <Link className="req-contract" href={`/contracts/${c.id}`}>{c.number ?? 'Договор без номера'}</Link>
        </div>
        <div className="req-amount">
          <div className="tabular-nums">{money(r.amount, r.currency)}</div>
          <div className="muted text-xs">{r.status === 'PAID' ? 'оплачено по заявке' : 'к оплате'}</div>
        </div>
      </div>

      <div className="req-tags">
        <span className={`badge ${tone}`}>{label}</span>
        {r.status !== 'PAID' && r.payState === 'PAID' && <span className="badge b-ok" title="Сумма заявки уже оплачена: платежи приложения и рост «Оплачено» в Google Таблице после заявки">✓ оплачено — отметьте заявку</span>}
        {r.status !== 'PAID' && r.payState === 'PARTIAL' && <span className="badge b-warn" title="Платежи приложения и рост «Оплачено» в Google Таблице после заявки">оплачено частично: {money(r.paidAmount!, r.currency)} из {money(r.amount, r.currency)}</span>}
        <span className={`req-tag ${open && late > 0 ? 'req-tag-bad' : open && late === 0 ? 'req-tag-warn' : ''}`} title={`Оплатить до ${fmtDate(r.dueDate)}`}>
          <Icon name="calendar" size={14} />{due}{open && late !== 0 && <span className="muted"> · {fmtDate(r.dueDate)}</span>}
        </span>
        {memo && <span className="req-tag" title={r.comment ?? ''}><Icon name="memo" size={14} />СЗ {memo.no}{memo.line ? `, строка ${memo.line}` : ''} · {memo.terms}</span>}
      </div>
      {r.comment && !memo && <p className="text-sm">{r.comment}</p>}

      {amount > 0 && (
        <div className="req-progress" aria-label="Состояние договора">
          <div className="req-bar">
            <span className="req-bar-paid" style={{ width: `${pct(paidSum)}%` }} />
            {open && <span className="req-bar-req" style={{ width: `${pct(Math.min(req, debt))}%` }} />}
          </div>
          <div className="req-legend">
            <span><i className="dot dot-paid" />оплачено {money(c.paid!)} из {money(c.amount!)}</span>
            <span><i className="dot dot-debt" />долг {money(c.debt!)}</span>
            {open && <span>после оплаты останется <b className={after > 0 ? 'b-err' : 'b-ok'}>{after > 0 ? money(after.toFixed(2)) : '0 — договор закрыт'}</b>{req > debt + 0.005 && <b className="b-warn"> · заявка больше долга</b>}</span>}
          </div>
        </div>
      )}

      <div className="req-foot">
        <span className="muted text-xs">Заявил: <b>{r.createdBy.name ?? '—'}</b>{r.decidedBy ? <> · {r.status === 'REJECTED' ? 'отклонил' : 'согласовал'}: <b>{r.decidedBy.name}</b></> : null}</span>
        <div className="flex gap-2 flex-wrap">
          {canCancel && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={async () => await confirmDialog('Отменить заявку?') && act('cancel')}>Отменить</button>}
          {canReject && <button className="btn btn-sm req-reject" disabled={busy} onClick={reject}>Отклонить</button>}
          {canApprove && <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => act('approve')}>Согласовать</button>}
          {canPaid && <button className="btn btn-primary btn-sm" disabled={busy} onClick={paid}><Icon name="check" size={15} />Оплачено</button>}
        </div>
      </div>
      {r.rejectReason && <div className="text-sm b-err">Причина отклонения: {r.rejectReason}</div>}
      {r.paidNote && <div className="text-sm muted">Оплата: {r.paidNote}</div>}
      {error && <div role="alert" className="b-err text-sm">{error}</div>}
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
          <div className="panel p-3 req-stat" style={{ ['--req' as string]: 'var(--paid)' }}><div className="muted text-xs">Согласовано к оплате ({days} дн.)</div><div className="font-semibold tabular-nums">{byCur(cal.totals.approved)}</div>{cal.totals.approved.byCurrency.length > 0 && <div className="text-xs muted">≈ {money(cal.totals.approved.totalUzs)} UZS{cal.totals.approved.uzsComplete ? '' : ' (нет курса для части валют)'}</div>}</div>
          <div className="panel p-3 req-stat" style={{ ['--req' as string]: 'var(--pending)' }}><div className="muted text-xs">Ждут согласования</div><div className="font-semibold">{cal.awaiting}</div><div className="text-xs muted tabular-nums">{byCur(cal.totals.requested)}</div></div>
          <div className="panel p-3 req-stat" style={{ ['--req' as string]: cal.overdue.items.length ? 'var(--debt)' : 'var(--border)', ...(cal.overdue.items.length ? { borderColor: 'color-mix(in srgb, var(--debt) 45%, var(--border))' } : {}) }}><div className="muted text-xs">Дата прошла, не оплачено</div><div className={`font-semibold ${cal.overdue.items.length ? 'b-err' : ''}`}>{cal.overdue.items.length}</div><div className="text-xs muted tabular-nums">{byCur(cal.overdue)}</div></div>
        </div>
        {cal.overdue.items.length > 0 && (
          <section className="req-section req-section-bad">
            <div className="req-section-head">
              <h2><Icon name="bell" size={18} />Просрочено — дата оплаты прошла</h2>
              <span className="tabular-nums">{plural(cal.overdue.items.length, 'заявка', 'заявки', 'заявок')} · <b>{byCur(cal.overdue)}</b></span>
            </div>
            <ul className="req-list">{cal.overdue.items.map((r) => <ReqRow key={r.id} r={r} onDone={load} today={cal.today} />)}</ul>
          </section>
        )}
        <section className="panel p-4 space-y-2">
          <div className="flex justify-between items-center gap-2 flex-wrap">
            <h2 className="font-semibold">Календарь</h2>
            <div className="flex gap-1">{[7, 30, 90].map((n) => <button key={n} className={`chip ${days === n ? 'chip-on' : ''}`} aria-pressed={days === n} onClick={() => setDays(n)}>{n} дн.</button>)}</div>
          </div>
          {busyDays.length === 0 ? <p className="muted text-sm">На ближайшие {days} дн. заявок нет.</p> : busyDays.map((d) => (
            <div key={d.date} className="pt-3 space-y-2">
              <div className="req-day">
                <b>{d.date === cal.today ? 'Сегодня, ' : d.date === addDay(cal.today) ? 'Завтра, ' : ''}{ruDay(d.date)}</b>
                <span className="tabular-nums"><span className="muted">{plural(d.items.length, 'заявка', 'заявки', 'заявок')} · </span><b>{byCur(d.all)}</b>{d.all.byCurrency.length > 1 && <span className="muted"> ≈ {money(d.all.totalUzs)} UZS</span>}</span>
              </div>
              <ul className="req-list">{d.items.map((r) => <ReqRow key={r.id} r={r} onDone={load} today={cal.today} />)}</ul>
            </div>
          ))}
        </section>
        <section className="panel p-4 space-y-2">
          <label className="text-sm flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} style={{ accentColor: 'var(--accent)' }} />Все заявки (включая оплаченные, отклонённые и отменённые)</label>
          {showAll && (all ? <ul className="req-list">{all.map((r) => <ReqRow key={r.id} r={r} onDone={load} today={cal.today} />)}</ul> : <p className="muted text-sm">Загрузка…</p>)}
        </section>
      </>)}
      {adding && <NewRequest onDone={load} onClose={() => setAdding(false)} />}
    </div>
  );
}
