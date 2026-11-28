'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { useLiveRefresh } from './live';
import { useSession } from './session';

export type SheetChange = { id: string; at: string; contractId: string | null; rowNumber: number | null; supplierName: string | null; contractNo: string | null; kind: string; field: string | null; fromValue: string | null; toValue: string | null; note: string | null; seenAt: string | null };

const KIND: Record<string, string> = { FIELD: 'Поле', PLAN: 'План', PAID: 'Оплата', ROW_ADDED: 'Новая строка', ROW_REMOVED: 'Удалена строка' };
export const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'только что';
  if (s < 3600) return `${Math.floor(s / 60)} мин назад`;
  if (s < 86400) return `${Math.floor(s / 3600)} ч назад`;
  return new Date(iso).toLocaleDateString('ru-RU');
};

/** Строка изменения: что, было → стало, пояснение. */
export function ChangeRow({ c, showContract }: { c: SheetChange; showContract?: boolean }) {
  const warn = c.kind === 'PAID' || c.kind === 'ROW_REMOVED' || /НЕ применено|ВНИМАНИЕ|УМЕНЬШЕНА/.test(c.note ?? '');
  return (
    <li className={`py-1.5 border-b last:border-b-0 text-sm ${c.seenAt ? 'opacity-70' : ''}`} style={{ borderColor: 'var(--border)' }}>
      <div className="flex items-baseline justify-between gap-3 flex-wrap">
        <span>
          {!c.seenAt && <span className="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style={{ background: 'var(--pending)' }} aria-label="не просмотрено" />}
          <span className="badge b-mute mr-1.5">{KIND[c.kind] ?? c.kind}</span><b>{c.field}</b>
          {showContract && c.contractId && <> · <Link className="underline" href={`/contracts/${c.contractId}`}>{c.contractNo ?? 'договор'}</Link><span className="muted text-xs"> {c.supplierName}</span></>}
        </span>
        <span className="muted text-xs whitespace-nowrap">{ago(c.at)}{c.rowNumber ? ` · строка ${c.rowNumber}` : ''}</span>
      </div>
      {(c.fromValue !== null || c.toValue !== null) && <div className="tabular-nums"><span className="muted">{c.fromValue ?? '—'}</span> → <b>{c.toValue ?? '—'}</b></div>}
      {c.note && <div className={`text-xs ${warn ? 'b-warn' : 'muted'}`}>{c.note}</div>}
    </li>
  );
}

/** Блок «Изменения из Google Sheets» в карточке договора: виден только тем, у кого есть право sheets.changes. */
export function SheetChangesBlock({ contractId, compact }: { contractId: string; compact?: boolean }) {
  const { can } = useSession();
  const allowed = can('sheets.changes');
  const [items, setItems] = useState<SheetChange[]>([]);
  const load = useCallback(() => { if (allowed) api<{ items: SheetChange[] }>('GET', `/sheet-sync/changes?contractId=${contractId}&limit=${compact ? 5 : 30}`).then((r) => setItems(r.items)).catch(() => {}); }, [allowed, contractId, compact]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load);
  if (!allowed || items.length === 0) return null;
  const unseen = items.filter((i) => !i.seenAt).length;
  return (
    <section className="panel p-4 space-y-2" style={unseen ? { borderColor: 'var(--pending)' } : undefined}>
      <div className="flex justify-between items-center gap-2 flex-wrap">
        <h2 className="font-semibold">Изменения из Google Sheets {unseen > 0 && <span className="badge b-warn">новых: {unseen}</span>}</h2>
        {unseen > 0 && <button className="btn" onClick={() => api('POST', '/sheet-sync/changes/seen', { contractId }).then(load)}>Отметить просмотренными</button>}
      </div>
      <ul>{items.map((c) => <ChangeRow key={c.id} c={c} />)}</ul>
    </section>
  );
}

/** Число непросмотренных изменений (для значка в меню) и их распределение по договорам (для подсветки строк). */
export function useSheetSummary() {
  const { can } = useSession();
  const allowed = can('sheets.changes');
  const [unseen, setUnseen] = useState(0);
  const [byContract, setBy] = useState<Record<string, { count: number; fields: string[]; lastAt: string }>>({});
  const load = useCallback(() => {
    if (!allowed) return;
    api<{ unseen: number }>('GET', '/sheet-sync/changes/count').then((r) => setUnseen(r.unseen)).catch(() => {});
    api<{ byContract: typeof byContract }>('GET', '/sheet-sync/changes/summary').then((r) => setBy(r.byContract)).catch(() => {});
  }, [allowed]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load, 8000);
  return { allowed, unseen, byContract, reload: load };
}
