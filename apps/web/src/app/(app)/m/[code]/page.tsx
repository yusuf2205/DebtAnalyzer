'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, money } from '@/lib/api';

type Check =
  | { found: false }
  | {
    found: true; authentic: boolean; id: string; number: string; date: string; status: 'ACTIVE' | 'CANCELLED'; author: string | null;
    rows: { contractId: string; contract: string; supplier: string; amount: string; currency: string; note: string }[];
    totals: { currency: string; amount: string }[];
    requests: { total: number; approved: number; paid: number; rejected: number };
    approvals: { step: number; title: string; status: string; decidedAt: string | null; reason: string | null }[];
  };

const STEP: Record<string, string> = { APPROVED: '✅ согласовано', REJECTED: '❌ отклонено', PENDING: '⏳ ждёт решения', WAITING: '· в очереди' };

/**
 * Проверка бумажной служебной записки по QR-коду на бланке: навёл камеру телефона — видно, есть ли такая записка
 * в системе, совпадают ли напечатанные суммы с тем, что в системе сейчас, и где она: согласование, оплата.
 */
export default function MemoCheckPage() {
  const { code } = useParams<{ code: string }>();
  const [r, setR] = useState<Check | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { api<Check>('GET', `/memos/verify/${encodeURIComponent(decodeURIComponent(code))}`).then(setR).catch((e) => setError((e as Error).message)); }, [code]);
  if (error) return <p className="b-err" role="alert">{error}</p>;
  if (!r) return <p className="muted" role="status">Проверяю записку…</p>;
  if (!r.found) return (
    <div className="panel p-5 space-y-2 max-w-xl">
      <h1 className="text-xl font-semibold">❌ Записка не найдена</h1>
      <p>Такой служебной записки нет в системе — или у вас нет к ней доступа. Бумажный бланк может быть поддельным: уточните у автора.</p>
    </div>);
  const st = r.status === 'CANCELLED' ? { t: 'Отменена', c: 'b-err' }
    : r.requests.rejected ? { t: 'Отклонена', c: 'b-err' }
    : r.requests.total && r.requests.paid === r.requests.total ? { t: 'Оплачена', c: 'b-ok' }
    : r.requests.total && r.requests.approved === r.requests.total ? { t: 'Согласована — можно оплачивать', c: 'b-ok' }
    : { t: 'На согласовании', c: 'b-warn' };
  return (
    <div className="space-y-4 max-w-2xl">
      <div className={`panel p-4 space-y-1 ${r.authentic ? 'memo-check-ok' : 'memo-check-bad'}`} role="status">
        <h1 className="text-xl font-semibold">{r.authentic ? '✅ Подлинная служебная записка' : '⚠ Бланк не совпадает с системой'}</h1>
        <p className="text-sm">{r.authentic
          ? 'Номер и суммы на бумаге совпадают с записью в системе.'
          : 'Записку изменили после печати (добавили договор или поменяли сумму) — или бланк подделан. Сверьте суммы ниже и распечатайте записку заново.'}</p>
      </div>
      <section className="panel p-4 space-y-2">
        <div className="flex justify-between gap-2 flex-wrap items-center">
          <h2 className="font-semibold">Записка {r.number} от {new Date(`${r.date}T00:00:00`).toLocaleDateString('ru-RU')}</h2>
          <span className={`badge ${st.c}`}>{st.t}</span>
        </div>
        {r.author && <p className="muted text-sm">Автор: {r.author}</p>}
        <ul className="text-sm space-y-1">{r.rows.map((x, i) => (
          <li key={i}><Link className="underline" href={`/contracts/${x.contractId}`}>{x.supplier} · №{x.contract}</Link> — <b>{money(x.amount)} {x.currency}</b> <span className="muted">({x.note})</span></li>))}</ul>
        {r.rows.length > 1 && <p className="text-sm font-semibold">Итого: {r.totals.map((t) => `${money(t.amount)} ${t.currency}`).join(' + ')}</p>}
        {r.requests.total > 0 && <p className="muted text-sm">Заявки на оплату: согласовано {r.requests.approved} из {r.requests.total}, оплачено {r.requests.paid}.</p>}
      </section>
      {r.approvals.length > 0 && (
        <section className="panel p-4 space-y-1.5">
          <h2 className="font-semibold">Подписи</h2>
          <ul className="text-sm space-y-1">{r.approvals.map((a) => (
            <li key={a.step}>{a.step}. {a.title} — {STEP[a.status] ?? a.status}{a.decidedAt ? ` ${new Date(a.decidedAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}` : ''}{a.reason ? ` · ${a.reason}` : ''}</li>))}</ul>
        </section>)}
      <div className="flex gap-2 flex-wrap">
        <a className="btn" href={`/api/memos/${r.id}/pdf`} target="_blank" rel="noreferrer">🖨 Открыть бланк</a>
        <Link className="btn" href={`/memos?q=${encodeURIComponent(r.number)}`}>Записка в списке</Link>
      </div>
    </div>
  );
}
