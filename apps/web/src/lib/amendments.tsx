'use client';
import { MoneyInput } from '@/lib/money-input';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, money } from './api';
import { confirmDialog } from './dialogs';

type Amendment = {
  id: string; number: string | null; date: string | null; amountBefore: string; amountAfter: string; delta: string; note: string | null;
  document: { id: string; filename: string } | null; createdBy: string | null; createdAt: string; cancelledAt: string | null; cancelledBy: string | null; canCancel: boolean;
};

const ru = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { timeZone: 'UTC' });
const signed = (v: string, cur: string) => `${Number(v) > 0 ? '+' : Number(v) < 0 ? '−' : '±'}${money(String(Math.abs(Number(v))), cur)}`;
/** «3 740 400,02» → «3740400.02» */
const norm = (v: string) => v.replace(/[\s\u00a0]/g, '').replace(',', '.');

/**
 * Доп. соглашения к договору (и к спецификации — это такой же договор в реестре): цепочка «было → стало», файл соглашения,
 * добавление нового (сумма меняется сразу: долг, статус оплаты и Google Таблица пересчитываются) и отмена последнего.
 */
export function AmendmentsBlock({ contractId, currency, amount, paid, manage, onChanged }: { contractId: string; currency: string; amount: string; paid: string; manage: boolean; onChanged: () => void }) {
  const [items, setItems] = useState<Amendment[] | null>(null);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ number: '', date: '', mode: 'amount' as 'amount' | 'delta', value: '', note: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const load = useCallback(() => api<{ items: Amendment[] }>('GET', `/contracts/${contractId}/amendments`).then((r) => setItems(r.items)).catch(() => setItems([])), [contractId]);
  useEffect(() => { load(); }, [load, amount]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const v = norm(f.value);
  const valid = f.mode === 'amount' ? /^\d{1,18}(\.\d{1,2})?$/.test(v) && Number(v) > 0 : /^[+-]?\d{1,18}(\.\d{1,2})?$/.test(v) && Number(v) !== 0;
  const after = valid ? (f.mode === 'amount' ? Number(v) : Number(amount) + Number(v)) : null;

  const save = async () => {
    if (after === null) return;
    setError('');
    let confirmOverpaid = false;
    if (after < Number(paid) - 0.005) {
      if (!await confirmDialog(`После соглашения сумма ${money(after.toFixed(2), currency)} меньше уже оплаченного (${money(paid, currency)}) — будет переплата ${money((Number(paid) - after).toFixed(2), currency)}. Всё верно?`)) return;
      confirmOverpaid = true;
    }
    setBusy(true);
    try {
      let documentId: string | null = null;
      const file = fileRef.current?.files?.[0];
      if (file) { const fd = new FormData(); fd.append('file', file); documentId = (await api<{ id: string }>('POST', `/contracts/${contractId}/documents`, fd)).id; }
      await api('POST', `/contracts/${contractId}/amendments`, {
        number: f.number.trim() || null, date: f.date || null, note: f.note.trim() || null, documentId, confirmOverpaid,
        ...(f.mode === 'amount' ? { amount: Number(v).toFixed(2) } : { delta: (Number(v) > 0 ? '+' : '') + Number(v).toFixed(2) }),
      });
      setOpen(false); setF({ number: '', date: '', mode: 'amount', value: '', note: '' });
      await load(); onChanged();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const cancel = async (a: Amendment) => {
    if (!await confirmDialog(`Отменить доп. соглашение${a.number ? ` №${a.number}` : ''}? Сумма договора вернётся к ${money(a.amountBefore, currency)}.`)) return;
    setError('');
    try { await api('DELETE', `/contracts/${contractId}/amendments/${a.id}`); await load(); onChanged(); } catch (e) { setError((e as Error).message); }
  };

  const live = (items ?? []).filter((a) => !a.cancelledAt);
  const original = live[0]?.amountBefore ?? amount;
  return (
    <section className="panel p-4 space-y-2" aria-label="Доп. соглашения">
      <div className="flex justify-between items-center gap-2 flex-wrap">
        <h2 className="font-semibold">Доп. соглашения ({live.length})</h2>
        {manage && !open && <button className="btn" onClick={() => setOpen(true)}>＋ Доп. соглашение</button>}
      </div>
      {items && items.length > 0 && (
        <ol className="amd-chain text-sm">
          <li><span className="muted">Исходная сумма</span> <b className="tabular-nums">{money(original, currency)}</b></li>
          {items.map((a) => (
            <li key={a.id} className={a.cancelledAt ? 'amd-cancelled' : ''}>
              <span>{`Доп. согл.${a.number ? ` №${a.number}` : ''}${a.date ? ` от ${ru(a.date)}` : ''}`}</span>{' '}
              <b className="tabular-nums">{signed(a.delta, currency)}</b>{' '}
              <span className="muted">→</span> <b className="tabular-nums">{money(a.amountAfter, currency)}</b>
              {a.document && <> · <a className="underline" href={`/api/contracts/${contractId}/documents/${a.document.id}`} target="_blank" rel="noreferrer">📎 {a.document.filename}</a></>}
              <span className="muted text-xs"> · {a.createdBy ?? '—'}, {new Date(a.createdAt).toLocaleDateString('ru-RU')}</span>
              {a.note && <div className="muted text-xs">{a.note}</div>}
              {a.cancelledAt && <div className="text-xs b-err">отменено{a.cancelledBy ? ` (${a.cancelledBy})` : ''}</div>}
              {manage && a.canCancel && <button className="btn btn-ghost btn-sm" onClick={() => cancel(a)}>Отменить</button>}
            </li>))}
        </ol>)}
      {items && !items.length && !open && <p className="muted text-sm">Соглашений нет. Если поставщик изменил договор или спецификацию — добавьте доп. соглашение: сумма изменится сразу (долг, статус оплаты и Google Таблица), а прежняя останется в истории. Файл соглашения можно прислать боту или загрузить на странице «Загрузить договор» — он найдёт договор сам.</p>}
      {open && (
        <div className="panel p-3 space-y-2">
          <div className="grid sm:grid-cols-2 gap-2">
            <label className="fl"><span>№ соглашения</span><input className="input w-full" value={f.number} onChange={set('number')} placeholder="2" /></label>
            <label className="fl"><span>Дата</span><input className="input w-full" type="date" value={f.date} onChange={set('date')} /></label>
            <label className="fl"><span>Что меняется</span><select className="input w-full" value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value as 'amount' | 'delta', value: '' })}><option value="amount">Новая сумма договора</option><option value="delta">Изменение суммы (+/−)</option></select></label>
            <label className="fl"><span>{f.mode === 'amount' ? `Новая сумма, ${currency} *` : `На сколько, ${currency} * (−5000000 — уменьшить)`}</span><MoneyInput className="input w-full" signed={f.mode === 'delta'} aria-label="Сумма доп. соглашения" value={f.value} onChange={(v) => setF({ ...f, value: v })} placeholder={f.mode === 'amount' ? '120 000 000' : '+20 000 000'} /></label>
            <label className="fl sm:col-span-2"><span>Комментарий</span><input className="input w-full" value={f.note} onChange={set('note')} placeholder="Например: доп. объём металла" /></label>
            <label className="fl sm:col-span-2"><span>Файл соглашения (необязательно)</span><input ref={fileRef} type="file" aria-label="Файл доп. соглашения" accept=".pdf,.png,.jpg,.jpeg,.docx" /></label>
          </div>
          {after !== null && <p className="text-sm">Сумма: <b className="tabular-nums">{money(amount, currency)}</b> → <b className="tabular-nums">{money(after.toFixed(2), currency)}</b>{after < Number(paid) - 0.005 && <span className="b-warn"> · будет переплата {money((Number(paid) - after).toFixed(2), currency)}</span>}</p>}
          {error && <p role="alert" className="b-err text-sm">{error}</p>}
          <div className="flex gap-2"><button className="btn btn-primary" disabled={busy || after === null} onClick={save}>{busy ? 'Сохраняю…' : 'Сохранить — сумма изменится сразу'}</button><button className="btn" onClick={() => { setOpen(false); setError(''); }}>Отмена</button></div>
        </div>)}
      {!open && error && <p role="alert" className="b-err text-sm">{error}</p>}
    </section>
  );
}
