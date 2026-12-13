'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { useSession } from './session';
import { confirmDialog, promptDialog } from '@/lib/dialogs';

type Period = { closedThrough: string | null; history: { at: string; byEmail: string; action: 'close' | 'reopen'; from: string | null; to: string | null; reason?: string | null }[]; months: { month: string; lastDay: string; closed: boolean; payments: number; unfinished: number }[] };
const ruMonth = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const ruDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * «Закрытие месяца»: после сверки месяц замораживается — платежи с датой в нём нельзя создать, изменить, подтвердить
 * или отменить; исправления только сторно/исправлением с датой в открытом периоде. Открыть обратно — с причиной.
 */
export function PeriodPanel() {
  const { can } = useSession();
  const [p, setP] = useState<Period | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<Period>('GET', '/period').then(setP).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  if (!p) return null;
  const manage = can('payments.approve');
  const lastClosed = p.months.find((m) => m.closed);
  const act = async (path: string, body: unknown) => {
    setBusy(true); setError('');
    try { await api('POST', `/period/${path}`, body); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const close = async (m: string) => await confirmDialog(`Закрыть период по ${ruMonth(m)} включительно? Платежи с датой в закрытом периоде нельзя будет создать, изменить или подтвердить.`) && act('close', { month: m });
  const reopen = async (m: string) => { const reason = await promptDialog(`Открыть ${ruMonth(m)} (и всё после него) обратно? Укажите причину:`); if (reason) act('reopen', { month: m, reason }); };
  return (
    <section className="panel p-3 text-sm space-y-2">
      <div className="flex justify-between gap-2 flex-wrap items-center">
        <span>🔒 <b>Закрытие месяца:</b> {p.closedThrough ? <>закрыто по <b>{ruDate(p.closedThrough)}</b></> : 'закрытых периодов нет'}</span>
        <button className="underline muted text-xs" onClick={() => setOpen((x) => !x)} aria-expanded={open}>{open ? 'свернуть' : manage ? 'закрыть / открыть месяц' : 'подробнее'}</button>
      </div>
      {open && (
        <div className="space-y-2">
          <p className="text-xs muted">После сверки месяц закрывают: отчёты за него перестают меняться задним числом. Платежи с датой в закрытом периоде нельзя создать, изменить, подтвердить или отменить — исправления делаются сторно или исправлением с датой в открытом месяце.</p>
          <ul className="grid sm:grid-cols-2 gap-x-6">
            {p.months.map((m) => (
              <li key={m.month} className="flex justify-between gap-2 py-0.5">
                <span>{m.closed ? '🔒' : '○'} {ruMonth(m.month)} <span className="muted text-xs">· платежей {m.payments}{m.unfinished ? <span className="b-warn"> · незавершённых {m.unfinished}</span> : null}</span></span>
                {manage && !m.closed && <button className="underline text-xs" disabled={busy} onClick={() => close(m.month)} title="закрываются этот месяц и все более ранние">закрыть по этот месяц</button>}
                {manage && m.closed && m.month === lastClosed?.month && <button className="underline text-xs" disabled={busy} onClick={() => reopen(m.month)}>открыть</button>}
              </li>
            ))}
          </ul>
          {error && <p role="alert" className="b-err text-xs">{error}</p>}
          {p.history.length > 0 && <details className="text-xs muted"><summary className="cursor-pointer">История</summary><ul>{p.history.map((h, i) => <li key={i}>{new Date(h.at).toLocaleString('ru-RU')} — {h.byEmail}: {h.action === 'close' ? `закрыт по ${h.to && ruDate(h.to)}` : `открыт обратно (теперь закрыто по ${h.to ? ruDate(h.to) : '—'})${h.reason ? `: ${h.reason}` : ''}`}</li>)}</ul></details>}
        </div>
      )}
    </section>
  );
}
