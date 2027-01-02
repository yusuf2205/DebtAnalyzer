'use client';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, money } from '@/lib/api';
import { HistorySection } from '@/lib/history';
import { ContractComments } from '@/lib/comments';
import { useLiveRefresh } from '@/lib/live';
import { SheetChangesBlock } from '@/lib/sheet-changes';
import { useSession } from '@/lib/session';
import { ContractEditor } from '@/lib/contract-form';
import { DocLink } from '@/lib/doc-link';
import { OriginBadge, PAY_KIND, PayBadge, Stat, StateBadge } from '@/lib/ui';
import { alertDialog, confirmDialog } from '@/lib/dialogs';
import { OwnerSelect, useOwners } from '@/lib/owner-select';
import { AmendmentsBlock } from '@/lib/amendments';
import { DeliveryBlock } from '@/lib/delivery';
import { ItemsBlock } from '@/lib/contract-items';
import { ToPhone } from '@/lib/devices';

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

export default function ContractPage() {
  const { id } = useParams<{ id: string }>();
  const { can } = useSession();
  const [c, setC] = useState<any>(null);
  const [error, setError] = useState('');
  const [edit, setEdit] = useState(false);
  const [ownerEdit, setOwnerEdit] = useState(false);
  const [owner, setOwner] = useState('');
  const owners = useOwners(can('contracts.manage') && can('contracts.all'));
  const fileRef = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const load = useCallback(() => api('GET', `/contracts/${id}`).then(setC).catch((e) => setError(e.message)), [id]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load);
  const act = async (fn: () => Promise<any>) => { setError(''); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } };

  if (!c) return <p className="muted">{error || 'Загрузка…'}</p>;
  const archived = c.status === 'ARCHIVED';
  const manage = can('contracts.manage') && !archived;
  const assign = can('contracts.manage') && !!c.seesAll;
  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex justify-between gap-3 flex-wrap items-start">
        <div>
          <Link href="/contracts" className="muted text-sm">← Договоры</Link>
          <h1 className="text-xl font-semibold">{c.number ?? 'Без номера'} {archived && <span className="badge b-mute">архив</span>}</h1>
          <p className="muted"><Link className="underline" href={`/suppliers/${c.supplier.id}`}>{c.supplier.name}</Link>{c.project && <> · {c.project}</>}{c.contractDate && <> · от {new Date(c.contractDate).toLocaleDateString('ru-RU')}</>}</p>
        </div>
        <div className="flex gap-2 flex-wrap">
          {can('payments.create') && !archived && <Link className="btn btn-primary" href={`/memos?contract=${id}`}>Служебная записка</Link>}
          {manage && <button className="btn" onClick={() => setEdit(true)}>Редактировать</button>}
          {can('contracts.archive') && (archived
            ? <button className="btn" onClick={() => act(() => api('POST', `/contracts/${id}/restore`))}>Восстановить</button>
            : <button className="btn" onClick={async () => await confirmDialog('Архивировать договор? Он исчезнет из списков и итогов, но сохранится в системе.') && act(() => api('POST', `/contracts/${id}/archive`))}>В архив</button>)}
          {can('contracts.delete') && <button className="btn" style={{ color: 'var(--debt)' }} onClick={() => act(async () => {
            const d = await api<{ number: string | null; blockers: string[]; memos: string[]; requests: number; documents: number; fromSheet: boolean; sourceRow: number | null }>('GET', `/contracts/${id}/delete-check`);
            if (d.blockers.length) { await alertDialog(`Удалить договор нельзя: ${d.blockers.join('; ')}.\n\nОтправьте его в архив.`); return; }
            const also = [d.memos.length && `служебные записки: ${d.memos.join(', ')}`, d.requests && `заявки на оплату: ${d.requests}`, d.documents && `документы: ${d.documents}`].filter(Boolean);
            const sheet = d.fromSheet ? `\n\nВажно: если строка договора${d.sourceRow ? ` (строка ${d.sourceRow})` : ''} ещё есть в Google Таблице, удалите её и там — иначе договор снова появится при синхронизации.` : '';
            if (!await confirmDialog(`Удалить договор ${d.number ?? ''} безвозвратно?${also.length ? `\n\nВместе с ним удалятся — ${also.join('; ')}.` : ''}${sheet}`)) return;
            await api('DELETE', `/contracts/${id}`);
            router.push('/contracts');
          })}>Удалить</button>}
        </div>
      </div>
      {error && <p role="alert" className="b-err">{error}</p>}
      <SheetChangesBlock contractId={id} />

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <Stat label={`Сумма договора, ${c.currency}`} value={money(c.amount)} />
        <Stat label="Оплачено (остаток + платежи)" value={money(c.paid)} tone="b-ok" />
        <Stat label="Остаток задолженности" value={Number(c.debt) ? money(c.debt) : '—'} tone="b-err" />
        <Stat label="Переплата" value={Number(c.overpaid) ? money(c.overpaid) : '—'} tone="b-info" />
        <Stat label="Плановые платежи" value={Number(c.planned) ? money(c.planned) : '—'} tone="b-info" />
      </div>
      <div className="flex gap-3 items-center flex-wrap"><StateBadge state={c.state} /><OriginBadge c={c} />
        <span className="muted text-sm">Долг = {money(c.debtDetails.contractAmount)} − {money(c.debtDetails.openingPaid)} (начальная оплата) − {money(c.debtDetails.newApprovedPaid)} (подтверждённые платежи приложения). План на долг не влияет.</span></div>

      <AmendmentsBlock contractId={id} currency={c.currency} amount={c.amount} paid={c.paid} manage={manage} onChanged={load} />

      <DeliveryBlock contractId={id} delivery={c.delivery} paid={Number(c.paid) > 0} manage={can('contracts.manage')} onChanged={load} />
      <ItemsBlock contractId={id} currency={c.currency} manage={can('contracts.manage')} />

      {edit && <ContractEditor id={id} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); load(); }} />}

      <section className="panel p-4 space-y-1">
        <h2 className="font-semibold">Сведения</h2>
        <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-1 text-sm">
          <div><dt className="muted inline">Товар: </dt><dd className="inline">{c.goods ?? '—'}</dd></div><div><dt className="muted inline">Исполнитель: </dt><dd className="inline">{c.executor ?? '—'}</dd></div>{(c.seesAll || c.createdBy) && <div><dt className="muted inline">Загрузил: </dt><dd className="inline">{c.createdBy?.name ?? 'импорт / Google Таблица'}{assign && !ownerEdit && <> <button className="underline text-xs" style={{ color: "var(--accent)" }} onClick={() => { setOwner(c.createdBy?.id ?? ''); setOwnerEdit(true); }}>назначить менеджеру</button></>}</dd>
            {assign && ownerEdit && <div className="flex gap-1.5 items-center flex-wrap mt-1">
              <OwnerSelect owners={owners} value={owner} onChange={setOwner} label="Кому назначить договор" />
              <button className="btn btn-sm btn-primary" onClick={() => act(async () => { await api('POST', '/contracts/bulk', { action: 'owner', ids: [c.id], ownerId: owner || null }); setOwnerEdit(false); })}>Сохранить</button>
              <button className="btn btn-sm" onClick={() => setOwnerEdit(false)}>Отмена</button>
              <span className="muted text-xs basis-full">Сотрудник увидит договор у себя на сайте и в боте и сможет делать по нему служебные записки и платежи.</span></div>}</div>}
          <div className="sm:col-span-2"><dt className="muted inline">Примечание: </dt><dd className="inline whitespace-pre-line">{c.notes ?? '—'}</dd></div>
          <div className="sm:col-span-2 muted text-xs">{c.sourceBatchId ? `Источник: таблица реестра (загружена в систему), строка ${c.sourceRow}; «Оплачено» в таблице: ${money(c.sourcePaid)}` : 'Создан вручную'}</div>
        </dl>
      </section>

      <section className="panel p-4 space-y-2">
        <div className="flex justify-between items-center gap-2 flex-wrap"><h2 className="font-semibold">График платежей (план)</h2>{can('plans.view') && <Link className="btn" href={`/calendar?contractId=${id}`}>Планировать в календаре</Link>}</div>
        <p className="muted text-xs">План не уменьшает долг — это только намерение платить. Фактом считаются подтверждённые платежи.</p>
        {c.plans.length ? <table className="tbl"><thead><tr><th>Период</th><th>Неделя</th><th className="num">Сумма</th><th>Источник</th></tr></thead>
          <tbody>{c.plans.map((p: any) => <tr key={p.id}><td>{MONTHS[p.month - 1]} {p.year}</td><td>W{p.week}</td><td className="num b-info">{money(p.amount, p.currency)}</td><td>{p.source === 'IMPORT' ? 'из таблицы' : 'вручную'}</td></tr>)}</tbody></table>
          : <p className="muted text-sm">План не задан.</p>}
      </section>

      <section className="panel p-4 space-y-2">
        <div className="flex justify-between items-center gap-2 flex-wrap"><h2 className="font-semibold">Платежи ({c.payments.length})</h2>
          {can('payments.create') && !archived && <Link className="btn" href={`/payments/new?contractId=${id}`}>Добавить платёж</Link>}</div>
        <p className="muted text-xs">В долг входят только подтверждённые платежи. «В остатке» — платёж уже учтён в историческом «Оплачено» (сверка), повторно не вычитается.</p>
        {c.payments.length > 0 && <table className="tbl"><thead><tr><th>Дата</th><th>Тип</th><th className="num">Сумма</th><th>Статус</th><th>Документ / транзакция</th></tr></thead>
          <tbody>{c.payments.map((p: any) => <tr key={p.id}><td><Link className="underline" href={`/payments/${p.id}`}>{new Date(p.paymentDate).toLocaleDateString('ru-RU')}</Link></td><td>{PAY_KIND[p.kind]}</td>
            <td className={`num ${p.kind === 'PAYMENT' ? 'b-ok' : 'b-err'}`}>{money(p.amount, p.currency)}</td><td><PayBadge status={p.status} />{p.reflectedInOpening && <span className="badge b-info ml-1">в остатке</span>}</td>
            <td className="text-xs">{[p.bankDocument, p.transactionNo].filter(Boolean).join(' / ')}</td></tr>)}</tbody></table>}
        {c.reconciliation.length > 0 && <div className="panel p-3" style={{ borderColor: 'var(--pending)' }}><b className="b-warn">Сверка с источником: {c.reconciliation.length}</b> <Link className="underline text-sm" href="/reconciliation">открыть сверку</Link>
          <ul className="text-sm list-disc pl-5">{c.reconciliation.map((t: any) => <li key={t.id}>{t.status === 'PENDING' || t.status === 'MATCHED' ? 'Открыта' : t.status === 'CONFIRMED' ? 'Применена' : 'Отклонена'}: {(t.details.changes ?? []).map((x: any) => `${x.field}: ${x.from} → ${x.to}`).join('; ')}</li>)}</ul></div>}
      </section>

      <section className="panel p-4 space-y-2">
        <div className="flex justify-between items-center"><h2 className="font-semibold">Документы ({c.documents.length})</h2>
          {manage && <><input ref={fileRef} type="file" hidden accept=".pdf,.png,.jpg,.jpeg,.docx,.xlsx" onChange={(e) => { const file = e.target.files?.[0]; if (!file) return; const fd = new FormData(); fd.append('file', file); act(() => api('POST', `/contracts/${id}/documents`, fd)); e.target.value = ''; }} />
            <button className="btn" onClick={() => fileRef.current?.click()}>Прикрепить файл</button></>}</div>
        <ul className="text-sm space-y-1">{c.documents.map((d: any) => (
          <li key={d.id} className="flex gap-2 items-center flex-wrap"><DocLink href={`/api/contracts/${id}/documents/${d.id}`} doc={d} /><span className="muted text-xs">{(d.size / 1024).toFixed(0)} КБ · {new Date(d.createdAt).toLocaleDateString('ru-RU')}</span>
            <ToPhone href={`/api/contracts/${id}/documents/${d.id}`} name={d.filename ?? 'Договор'} />
            {d.driveUrl ? <a className="underline text-xs" href={d.driveUrl} target="_blank" rel="noreferrer">Google Drive ↗</a> : c.driveConnected && <span className="muted text-xs">отправляется в Google Drive…</span>}
            {manage && <button className="btn" onClick={async () => await confirmDialog('Удалить документ из договора? Запись сохранится в журнале.') && act(() => api('DELETE', `/contracts/${id}/documents/${d.id}`))}>Удалить</button>}</li>))}
          {!c.documents.length && <li className="muted">Документов нет. Допустимо: PDF, PNG, JPG, DOCX, XLSX до 20 МБ. Договор, загруженный в служебную записку или в Telegram-бот, прикрепляется сюда сам.</li>}</ul>
        <p className="muted text-xs">Файлы хранятся на сервере (NAS){c.driveConnected ? ' и копией в Google Drive — папка «Procurement Finance — договоры».' : '. Копия в Google Drive появится после подключения Google на странице «Google Sheets» («Подключить Google (запись и копии)»).'}
          {c.sheet && <> · <a className="underline" href={c.sheet.url} target="_blank" rel="noreferrer">Строка {c.sheet.row} в Google Таблице ↗</a></>}</p>
      </section>

      <ContractComments contractId={id} />
      <HistorySection items={c.history} />
    </div>
  );
}
