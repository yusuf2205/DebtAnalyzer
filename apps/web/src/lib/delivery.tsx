'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { promptDialog, confirmDialog } from '@/lib/dialogs';

type Delivery = { deliveredAt: string | null; note: string | null; by: string | null; firstPaidAt: string | null } | undefined;
const ru = (s: string) => new Date(s).toLocaleDateString('ru-RU');
const daysSince = (iso: string) => Math.floor((Date.now() - new Date(`${iso}T00:00:00`).getTime()) / 86400_000);

/**
 * Поставка по договору: «Товар получен» — после оплаты без этой отметки менеджеру приходят напоминания в Telegram
 * («оплачено, а товар не получен»). Отметку можно снять, если поставили по ошибке.
 */
export function DeliveryBlock({ contractId, delivery, paid, manage, onChanged }: { contractId: string; delivery: Delivery; paid: boolean; manage: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  if (!delivery) return null;
  const set = async (delivered: boolean) => {
    let note: string | null | undefined;
    if (delivered) { note = await promptDialog('Товар получен. Пометка (номер накладной, что получено — можно оставить пустым):', ''); if (note === null) return; }
    else if (!await confirmDialog('Снять отметку «Товар получен»?')) return;
    setBusy(true); setError('');
    try { await api('POST', `/contracts/${contractId}/delivery`, { delivered, ...(note ? { note } : {}) }); onChanged(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  // Накладная (PDF, Word, фото): дата накладной — дата поставки, файл — в «Документы» договора
  const byInvoice = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true); setError(''); setInfo('');
    try {
      const fd = new FormData(); fd.append('file', f);
      const r = await api<{ date: string; note: string; warning: string | null }>('POST', `/contracts/${contractId}/delivery/invoice`, fd);
      setInfo(`Отмечено по накладной: ${r.note}${r.warning ? ` (${r.warning})` : ''}. Накладная добавлена в «Документы».`); onChanged();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const late = !delivery.deliveredAt && delivery.firstPaidAt ? daysSince(delivery.firstPaidAt) : null;
  return (
    <section className="panel p-4 flex gap-3 items-center flex-wrap" aria-label="Поставка" style={late !== null && late >= 14 ? { borderColor: 'var(--debt)' } : undefined}>
      <h2 className="font-semibold">Поставка</h2>
      {delivery.deliveredAt
        ? <span className="b-ok">📦 Товар получен {ru(delivery.deliveredAt)}{delivery.by ? ` — ${delivery.by}` : ''}{delivery.note ? ` · ${delivery.note}` : ''}</span>
        : paid && delivery.firstPaidAt
          ? <span className={late !== null && late >= 14 ? 'b-err' : 'b-warn'}>Товар не отмечен как полученный · первая оплата {ru(delivery.firstPaidAt)} ({late} дн. назад)</span>
          : <span className="muted">Товар ещё не получен</span>}
      {manage && (delivery.deliveredAt
        ? <button className="btn btn-sm" disabled={busy} onClick={() => set(false)}>Снять отметку</button>
        : <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => set(true)}>📦 Товар получен</button>)}
      {manage && (
        <label className="btn btn-sm" aria-disabled={busy} title="Накладная, счёт-фактура или ТТН — PDF, Word или фото: дата поставки берётся из накладной">
          📎 {delivery.deliveredAt ? 'Обновить по накладной' : 'По накладной'}
          <input type="file" className="sr-only" accept=".pdf,.docx,.jpg,.jpeg,.png" disabled={busy} aria-label="Загрузить накладную" onChange={(e) => { void byInvoice(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
      )}
      {busy && <span className="muted text-sm">Читаю…</span>}
      {info && <span role="status" className="b-ok text-sm">{info}</span>}
      {error && <span role="alert" className="b-err text-sm">{error}</span>}
    </section>
  );
}
