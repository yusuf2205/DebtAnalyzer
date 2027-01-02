'use client';
import { MoneyInput } from '@/lib/money-input';
import { useEffect, useMemo, useState } from 'react';
import { api, money } from '@/lib/api';
import { useSession } from '@/lib/session';
import { CURRENCIES, Modal } from '@/lib/ui';
import { confirmDialog } from '@/lib/dialogs';
import { DraftOffer, useSharedDraft } from '@/lib/devices';

const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
const AMOUNT = /^\d+(\.\d{1,2})?$/;
const clean = (v: string) => v.replace(/[\s ]/g, '').replace(',', '.');
/** «Договор №16 от 04.08.2026» → 2026-08-04 */
const dateFromNumber = (n: string) => { const m = /от\s*(\d{1,2})[./](\d{1,2})[./](\d{4})/i.exec(n); return m ? `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}` : null; };
const tashkentYm = () => { const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit' }).format(new Date()).split('-').map(Number); return y! * 12 + (m! - 1); };
const ymOf = (iso: string) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;   // «2026-07-10» → номер месяца
const ymYear = (ym: number) => Math.floor(ym / 12), ymMonth = (ym: number) => (ym % 12) + 1;

/**
 * Месяцы сетки плана: с месяца договора (дата договора, иначе дата создания) и дальше — до декабря текущего года,
 * не меньше 6 месяцев; если план уже есть раньше или позже — сетка расширяется до него.
 * Очень старый договор: начинаем за 6 месяцев до текущего (раньше — только если там есть план).
 */
export function planMonths(contractDate: string | null, createdAt: string | null, planKeys: string[]): number[] {
  const now = tashkentYm();
  let start = ymOf(contractDate ?? createdAt ?? new Date().toISOString());
  if (start < now - 6) start = now - 6;
  const planned = planKeys.map((k) => { const [y, m] = k.split('-').map(Number); return y! * 12 + m! - 1; });
  if (planned.length) start = Math.min(start, ...planned);
  const end = Math.max(ymYear(now) * 12 + 11, start + 5, ...planned);
  return Array.from({ length: end - start + 1 }, (_, i) => start + i);
}

type Supplier = { id: string; name: string } | null;

/** Контрагент: поиск по названию; если такого нет — при создании договора контрагент будет создан с этим названием. */
function SupplierField({ value, text, onPick, onText, allowNew }: { value: Supplier; text: string; onPick: (s: Supplier) => void; onText: (t: string) => void; allowNew: boolean }) {
  const [found, setFound] = useState<{ id: string; name: string }[]>([]);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (value || text.trim().length < 2) { setFound([]); return; }
    const t = setTimeout(() => api('GET', `/suppliers?q=${encodeURIComponent(text)}&pageSize=8`).then((r) => setFound(r.items.map((s: any) => ({ id: s.id, name: s.name })))).catch(() => {}), 200);
    return () => clearTimeout(t);
  }, [text, value]);
  return (
    <span className="relative block">
      <input className="input w-full" aria-label="Контрагент" value={value ? value.name : text} placeholder="Название контрагента"
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={(e) => { onPick(null); onText(e.target.value); setOpen(true); }} />
      {open && found.length > 0 && <ul className="panel absolute z-30 mt-1 p-1 w-full max-h-60 overflow-auto">{found.map((s) => (
        <li key={s.id}><button type="button" className="w-full text-left px-2 py-1 hover:underline text-sm" onMouseDown={(e) => e.preventDefault()} onClick={() => { onPick(s); onText(s.name); setOpen(false); }}>{s.name}</button></li>))}</ul>}
      {!value && text.trim().length >= 2 && <span className="muted text-xs">{allowNew ? (found.length ? 'Выберите из списка или оставьте — будет создан новый контрагент' : 'Новый контрагент будет создан с этим названием') : 'Выберите контрагента из списка'}</span>}
    </span>
  );
}

/**
 * Форма договора — создание и редактирование в одном окне: номер контракта с датой, контрагент, товар, сумма, оплачено, валюта,
 * остаток, график платежей по неделям (месяц × W1–W4), исполнитель, примечание. Изменение суммы, оплаченного или валюты — с причиной (журнал).
 */
export function ContractEditor({ id, preset, onClose, onSaved }: { id?: string | null; preset?: { supplier?: Supplier }; onClose: () => void; onSaved: (id: string) => void }) {
  const { can } = useSession();
  const editing = !!id;
  const [c, setC] = useState<any>(null);
  const [f, setF] = useState({ project: '', number: '', goods: '', amount: '', paid: '0', currency: 'USD', executor: '', notes: '', origin: '', reason: '' });
  const [supplier, setSupplier] = useState<Supplier>(preset?.supplier ?? null);
  const [supText, setSupText] = useState(preset?.supplier?.name ?? '');
  const [plan, setPlan] = useState<Record<string, string>>({});
  const [planDirty, setPlanDirty] = useState<Set<string>>(new Set());
  const [executors, setExecutors] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Новый договор вручную — общий черновик (начали на телефоне — закончили на компьютере)
  const draft = useSharedDraft(editing ? null : 'contract-new', { f, supplier, supText },
    (v) => { setF({ ...f, ...(v.f as typeof f) }); setSupplier((v.supplier as Supplier) ?? null); setSupText(String(v.supText ?? '')); },
    (v) => { const x = v.f as typeof f; return !x.number.trim() && !x.amount.trim() && !x.goods.trim() && !x.project.trim() && !x.notes.trim(); });
  useEffect(() => { api('GET', '/contracts/facets').then((r) => setExecutors(r.executors)).catch(() => {}); }, []);
  useEffect(() => {
    if (!id) return;
    api('GET', `/contracts/${id}`).then((x) => {
      setC(x);
      setF({ project: x.project ?? '', number: x.number ?? '', goods: x.goods ?? '', amount: x.amount, paid: x.openingPaid, currency: x.currency, executor: x.executor ?? '', notes: x.notes ?? '', origin: x.origin ?? '', reason: '' });
      setSupplier({ id: x.supplier.id, name: x.supplier.name }); setSupText(x.supplier.name);
      setPlan(Object.fromEntries(x.plans.map((p: any) => [`${p.year}-${p.month}-${p.week}`, String(Number(p.amount))])));
    }).catch((e) => setError(e.message));
  }, [id]);

  // Месяцы сетки — с месяца договора и дальше (см. planMonths); пересчитываются при загрузке договора
  const months = useMemo(() => (c ? planMonths(c.contractDate, c.createdAt, Object.keys(plan)) : []), [c]); // eslint-disable-line react-hooks/exhaustive-deps
  const crossYear = months.length > 0 && ymYear(months[0]!) !== ymYear(months[months.length - 1]!);
  const monthName = (ym: number) => `${MONTHS[ymMonth(ym) - 1]}${crossYear ? ` ${ymYear(ym)}` : ''}`;

  const amount = clean(f.amount), paid = clean(f.paid || '0');
  const newPaid = Number(c?.newPaid ?? 0);
  const rest = AMOUNT.test(amount) && AMOUNT.test(paid) ? Number(amount) - Number(paid) - newPaid : null;
  const financial = editing && c && ((AMOUNT.test(amount) && Number(amount) !== Number(c.amount)) || (AMOUNT.test(paid) && Number(paid) !== Number(c.openingPaid)) || f.currency !== c.currency);
  const canPlan = editing && can('plans.manage') && c?.status === 'ACTIVE';
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function save() {
    setError('');
    if (!f.number.trim()) return setError('Укажите номер контракта');
    if (!supplier && (editing || supText.trim().length < 2)) return setError(editing ? 'Выберите контрагента из списка' : 'Укажите контрагента');
    if (!AMOUNT.test(amount) || Number(amount) <= 0) return setError('Сумма: число больше нуля, например 1358432000');
    if (!AMOUNT.test(paid)) return setError('Оплачено: число, например 703764800');
    if (Number(paid) > Number(amount)) return setError('Оплачено не может быть больше суммы');
    if (financial && f.reason.trim().length < 3) return setError('Укажите причину изменения суммы, оплаченного или валюты');
    for (const k of planDirty) if (plan[k] && !AMOUNT.test(clean(plan[k]!))) { const [y, m, w] = k.split('-').map(Number); return setError(`План ${MONTHS[m! - 1]} ${y} W${w}: введите число`); }
    setBusy(true);
    try {
      let cid = id ?? '';
      const date = dateFromNumber(f.number);
      if (editing) {
        const body: any = { number: f.number.trim(), project: f.project.trim() || null, goods: f.goods.trim() || null, executor: f.executor.trim() || null, notes: f.notes.trim() || null, origin: f.origin || null };
        if (supplier!.id !== c.supplier.id) body.supplierId = supplier!.id;
        if (date && f.number.trim() !== (c.number ?? '')) body.contractDate = date;
        if (financial) Object.assign(body, { amount, openingPaid: paid, currency: f.currency, reason: f.reason.trim() });
        await api('PATCH', `/contracts/${id}`, body);
        if (canPlan && planDirty.size) {
          const cells = [...planDirty].map((k) => { const [y, m, w] = k.split('-').map(Number); const v = clean(plan[k] ?? ''); return { year: y, month: m, week: w, amount: v && Number(v) > 0 ? v : null }; });
          await api('PUT', `/calendar/contract/${id}/plans`, { cells });
        }
      } else {
        const body: any = { number: f.number.trim(), amount, currency: f.currency, openingPaid: paid, ...(supplier ? { supplierId: supplier.id } : { supplierName: supText.trim() }) };
        for (const k of ['project', 'goods', 'executor', 'notes'] as const) if (f[k].trim()) body[k] = f[k].trim();
        cid = (await api<{ id: string }>('POST', '/contracts', body)).id;
        draft.clear();
      }
      onSaved(cid);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function remove() {
    if (!await confirmDialog('Удалить договор? Он уйдёт в архив: исчезнет из списков и итогов, но сохранится в системе, и его можно восстановить.')) return;
    setBusy(true); setError('');
    try { await api('POST', `/contracts/${id}/archive`); onSaved(id!); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  if (editing && !c) return <Modal title="Договор" onClose={onClose} wide><p className="muted">{error || 'Загрузка…'}</p></Modal>;
  return (
    <Modal title={editing ? 'Редактирование договора' : 'Новый договор'} onClose={onClose} wide>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <DraftOffer d={draft} />
        <label className="fl"><span>Проект</span><input className="input w-full" value={f.project} onChange={set('project')} /></label>
        <label className="fl"><span>Номер контракта</span><input className="input w-full" value={f.number} onChange={set('number')} placeholder="Договор №16 от 04.08.2026" autoFocus={!editing} /></label>
        <div className="fl"><span>Контрагент</span><SupplierField value={supplier} text={supText} onPick={setSupplier} onText={setSupText} allowNew={!editing} /></div>
        <label className="fl"><span>Наименование товара</span><input className="input w-full" value={f.goods} onChange={set('goods')} /></label>
        <div className="grid grid-cols-3 gap-2">
          <label className="fl"><span>Сумма</span><MoneyInput className="input w-full" value={f.amount} onChange={(v) => setF({ ...f, amount: v })} /></label>
          <label className="fl"><span>Оплачено</span><MoneyInput className="input w-full" value={f.paid} onChange={(v) => setF({ ...f, paid: v })} /></label>
          <label className="fl"><span>Валюта</span><select className="input w-full" value={f.currency} onChange={set('currency')}>{CURRENCIES.map((x) => <option key={x}>{x}</option>)}</select></label>
        </div>
        {editing && <div className="flex justify-between items-center rounded-xl px-4 py-3" style={{ background: 'var(--panel-2)' }}>
          <span className="muted">Остаток{newPaid ? ' (с учётом платежей приложения)' : ''}:</span>
          <b className="tabular-nums">{rest === null ? '—' : `${money(String(Math.max(0, rest)))} ${f.currency}`}</b></div>}
        {financial && <label className="fl"><span>Причина изменения суммы / оплаченного / валюты *</span><input className="input w-full" value={f.reason} onChange={set('reason')} placeholder="Например: доп. соглашение №2" /></label>}

        {canPlan && (
          <div className="space-y-2">
            <b className="text-sm">График платежей по неделям ({months.length ? (crossYear ? `${monthName(months[0]!)} – ${monthName(months[months.length - 1]!)}` : `${MONTHS[ymMonth(months[0]!) - 1]} – ${MONTHS[ymMonth(months[months.length - 1]!) - 1]} ${ymYear(months[0]!)}`) : ''})</b>
            {months.map((ym) => (
              <div key={ym} className="plan-month space-y-1">
                <b>{monthName(ym).toUpperCase()}</b>
                <div className="grid grid-cols-4 gap-2">{[1, 2, 3, 4].map((w) => { const k = `${ymYear(ym)}-${ymMonth(ym)}-${w}`; return (
                  <label key={w} className="block"><span className="muted text-xs">W{w}</span>
                    <input className="input w-full" inputMode="decimal" aria-label={`${monthName(ym)} W${w}`} value={plan[k] ?? ''}
                      onChange={(e) => { setPlan({ ...plan, [k]: e.target.value }); setPlanDirty(new Set(planDirty).add(k)); }} /></label>); })}</div>
              </div>))}
          </div>)}

        <label className="fl"><span>Исполнитель</span><input className="input w-full" list="contract-executors" value={f.executor} onChange={set('executor')} /></label>
        <datalist id="contract-executors">{executors.map((x) => <option key={x} value={x} />)}</datalist>
        {editing && <label className="fl"><span>Тип договора</span><select className="input w-full" value={f.origin} onChange={set('origin')}><option value="">Не определён</option><option value="LOCAL">Местный</option><option value="FOREIGN">Зарубежный</option></select></label>}
        <label className="fl"><span>Примечание</span><textarea className="input w-full" rows={3} value={f.notes} onChange={set('notes')} /></label>
        {error && <p role="alert" className="b-err text-sm">{error}</p>}
        <div className="flex items-center gap-2 pt-3" style={{ borderTop: '1px solid var(--border)' }}>
          {editing && can('contracts.archive') && c.status === 'ACTIVE' && <button type="button" className="btn-danger-text" disabled={busy} onClick={remove}>Удалить</button>}
          <span className="flex-1" />
          <button type="button" className="btn" onClick={onClose}>Отмена</button>
          <button className="btn btn-primary" disabled={busy}>{editing ? 'Сохранить' : 'Создать'}</button>
        </div>
      </form>
    </Modal>
  );
}
