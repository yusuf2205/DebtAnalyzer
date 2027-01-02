'use client';
import { MoneyInput } from '@/lib/money-input';
import Link from 'next/link';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { confirmDialog } from '@/lib/dialogs';
import { api, csrfToken, money } from '@/lib/api';
import { useSession } from '@/lib/session';
import { CURRENCIES, Modal } from '@/lib/ui';
import { isMobileUa, QrCode } from '@/lib/devices';

/**
 * «Загрузить договор» — то же, что отправить файл боту в Telegram, но на сайте: файл читается (номер, дата, поставщик, ИНН,
 * сумма, график), данные можно поправить, затем договор создаётся в реестре (и появляется в Google Таблице) или файл
 * прикрепляется к уже существующему договору. Можно бросить сразу несколько файлов — каждый обрабатывается отдельно.
 */
type Extracted = {
  contractNumber: string | null; contractDate: string | null; specNo: string | null; specDate: string | null;
  supplierName: string | null; supplierInn: string | null; amount: string | null; currency: string | null;
  orderNo: string | null; goods: string | null; paymentTerms: { percent: number; label: string | null }[];
  /** Документ — доп. соглашение: номер, дата, изменение суммы (если указано только оно) */
  amendmentNo?: string | null; amendmentDate?: string | null; amountDelta?: string | null;
};
type AmendBody = { number: string | null; date: string | null; amount?: string; delta?: string; confirmOverpaid?: boolean };
type Done = { id: string; number: string | null; supplier: string; created: boolean; mismatch: string[]; amendment?: { amountBefore: string; amountAfter: string; currency: string; overpaid: string | null } | null };
type Candidate = { id: string; number: string | null; supplier: string; currency: string; amount: string; sure?: boolean };
type Read = {
  extracted: Extracted; method: 'ai' | 'text' | 'none'; warning: string | null; token: string | null; candidates: Candidate[];
  takenByOther?: boolean; duplicate?: { id: string; number: string | null; supplier: string; reason: 'file' | 'number'; visible: boolean } | null; contract: { id: string; number: string | null; supplier: string } | null; mismatch: string[];
  executor?: { current: string | null; choices: string[] };
};
type Fields = { contractNumber: string; contractDate: string; specNo: string; specDate: string; supplierName: string; supplierInn: string; amount: string; currency: string; orderNo: string; goods: string; executor: string };
type Item = { key: number; name: string; state: 'reading' | 'ready' | 'saving' | 'done' | 'error'; error?: string; read?: Read; f?: Fields; done?: Done };

const ACCEPT = '.pdf,.docx,.jpg,.jpeg,.png';
/** «3 740 400,02» → «3740400.02» (пробелы, запятая); пусто — null. */
const normAmount = (s: string) => {
  const v = s.replace(/[\s\u00a0]/g, '').replace(',', '.');
  return v === '' ? null : v;
};
const toFields = (x: Extracted, exec: string | null): Fields => ({
  contractNumber: x.contractNumber ?? '', contractDate: x.contractDate ?? '', specNo: x.specNo ?? '', specDate: x.specDate ?? '',
  supplierName: x.supplierName ?? '', supplierInn: x.supplierInn ?? '', amount: x.amount ?? '', currency: x.currency ?? '',
  orderNo: x.orderNo ?? '', goods: x.goods ?? '', executor: exec ?? '',
});
const missing = (f: Fields) => [!f.contractNumber.trim() && 'номер', !f.supplierName.trim() && 'поставщик', !(Number(normAmount(f.amount)) > 0) && 'сумма', !f.currency && 'валюта'].filter(Boolean) as string[];

export default function UploadPage() {
  const { can } = useSession();
  const canCreate = can('contracts.manage');
  const [items, setItems] = useState<Item[]>([]);
  const [drag, setDrag] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  const patch = (key: number, p: Partial<Item>) => setItems((xs) => xs.map((x) => (x.key === key ? { ...x, ...p } : x)));

  const readOne = async (file: File) => {
    const key = ++seq.current;
    setItems((xs) => [{ key, name: file.name, state: 'reading' }, ...xs]);
    const fd = new FormData(); fd.append('file', file); fd.append('mode', 'upload');
    try {
      const r = await api<Read>('POST', '/memos/read-file', fd);
      patch(key, { state: 'ready', read: r, f: toFields(r.extracted, r.executor?.current ?? null) });
    } catch (e) { patch(key, { state: 'error', error: (e as Error).message }); }
  };
  const addFiles = async (files: FileList | File[]) => { for (const f of Array.from(files)) await readOne(f); };   // по очереди — как в боте

  // Телефон как сканер: на компьютере — QR-код и уведомление на телефон; снимки с телефона сразу читаются здесь
  const [phone, setPhone] = useState(false);
  const [mobile, setMobile] = useState(true);
  useEffect(() => { setMobile(isMobileUa()); }, []);

  // «Поделиться» → Procurement Finance (Android): файлы ждут в хранилище служебного скрипта — забираем и читаем сразу
  const [shareNote, setShareNote] = useState('');
  useEffect(() => {
    // и без ?shared: если после «Поделиться» пришлось сначала войти, файлы всё равно дождались
    const wasShared = new URLSearchParams(location.search).has('shared');
    if (wasShared) history.replaceState(null, '', '/upload');
    if (typeof caches === 'undefined') return;
    (async () => {
      const files: File[] = [];
      try {
        const cache = await caches.open('pf-share');
        for (const req of await cache.keys()) {
          const res = await cache.match(req);
          if (res) files.push(new File([await res.blob()], decodeURIComponent(res.headers.get('x-name') ?? 'file'), { type: res.headers.get('content-type') ?? '' }));
          await cache.delete(req);
        }
      } catch { /* хранилище недоступно */ }
      if (!files.length) { if (wasShared) setShareNote('Файл из «Поделиться» не дошёл — выберите его здесь ещё раз.'); return; }
      setShareNote(`Получено из «Поделиться»: ${files.length} ${files.length === 1 ? 'файл' : 'файла(ов)'}`);
      await addFiles(files);
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (it: Item, body: { create: true; confirmDuplicate?: boolean } | { contractId: string; amendment?: AmendBody }) => {
    patch(it.key, { state: 'saving', error: undefined });
    const f = it.f!;
    try {
      const fields = 'create' in body ? {
        contractNumber: f.contractNumber, contractDate: f.contractDate || null, specNo: f.specNo, specDate: f.specDate || null,
        supplierName: f.supplierName, supplierInn: f.supplierInn.replace(/\s/g, ''), amount: normAmount(f.amount), currency: f.currency || null,
        orderNo: f.orderNo, goods: f.goods,
      } : undefined;
      const r = await api<{ contract: { id: string; number: string | null; supplier: string }; mismatch: string[]; amendment?: Done['amendment'] }>('POST', '/memos/attach-file', {
        token: it.read!.token, ...body, ...(fields ? { fields } : {}), ...('create' in body && f.executor.trim() ? { executor: f.executor.trim() } : {}),
      });
      patch(it.key, { state: 'done', done: { ...r.contract, created: 'create' in body, mismatch: r.mismatch, amendment: r.amendment ?? null } });
    } catch (e) {
      // соглашение уменьшает сумму ниже оплаченного — спрашиваем и повторяем с подтверждением
      const msg = (e as Error).message;
      // повторная загрузка того же договора — спрашиваем и создаём отдельный, только если пользователь подтвердил
      if ('create' in body && !body.confirmDuplicate && (e as { code?: string }).code === 'DUPLICATE_CONTRACT') {
        if (await confirmDialog(msg)) return save(it, { ...body, confirmDuplicate: true });
        patch(it.key, { state: 'ready', error: 'Не создан: такой договор уже есть' }); return;
      }
      if ('amendment' in body && body.amendment && !body.amendment.confirmOverpaid && /переплата/.test(msg) && await confirmDialog(msg)) return save(it, { ...body, amendment: { ...body.amendment, confirmOverpaid: true } });
      // файл в системе ждёт 30 минут; если он устарел — загрузите заново
      patch(it.key, { state: 'ready', error: (e as Error).message });
    }
  };

  return (
    <div className="space-y-4 max-w-5xl">
      <div>
        <h1 className="text-xl font-semibold">Загрузить договор</h1>
        <p className="muted text-sm">То же, что отправить файл боту в Telegram: система прочитает договор, спецификацию или доп. соглашение (номер, дату, поставщика, ИНН, сумму, график оплаты), вы проверите данные — и договор появится в реестре и в Google Таблице. Если договор уже есть — файл прикрепится к нему.</p>
      </div>

      <div className={`upload-drop ${drag ? 'is-drag' : ''}`} role="button" tabIndex={0} aria-label="Выбрать файлы для загрузки"
        onClick={() => fileRef.current?.click()} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click(); } }}
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files?.length) addFiles(e.dataTransfer.files); }}>
        <input ref={fileRef} type="file" hidden multiple accept={ACCEPT} aria-label="Файлы договоров" onChange={(e) => { if (e.target.files?.length) addFiles(e.target.files); e.target.value = ''; }} />
        <div className="text-3xl" aria-hidden>📄</div>
        <div className="font-semibold">Перетащите сюда файлы договоров или нажмите, чтобы выбрать</div>
        <div className="muted text-sm">PDF, Word (.docx) или фото (JPG, PNG), до 20 МБ. Можно несколько сразу.</div>
      </div>

      {!mobile && <div className="flex gap-2 flex-wrap items-center"><button type="button" className="btn" onClick={() => setPhone(true)}>📱 Сфотографировать телефоном</button><span className="muted text-sm">Снимок с телефона сразу появится здесь</span></div>}
      {phone && <ScanFromPhone onFiles={(fs) => addFiles(fs)} onClose={() => setPhone(false)} />}
      {shareNote && <p className="panel p-3 text-sm" role="status">📲 {shareNote}</p>}
      {items.map((it) => <UploadCard key={it.key} it={it} canCreate={canCreate} onChange={(f) => patch(it.key, { f })} onSave={(b) => save(it, b)} onRemove={() => setItems((xs) => xs.filter((x) => x.key !== it.key))} />)}
    </div>
  );
}

function UploadCard({ it, canCreate, onChange, onSave, onRemove }: { it: Item; canCreate: boolean; onChange: (f: Fields) => void; onSave: (b: { create: true; confirmDuplicate?: boolean } | { contractId: string; amendment?: AmendBody }) => void; onRemove: () => void }) {
  const r = it.read, f = it.f;
  const set = (k: keyof Fields) => (e: { target: { value: string } }) => onChange({ ...f!, [k]: e.target.value });
  const busy = it.state === 'saving';
  const head = (
    <div className="flex justify-between gap-2 items-start">
      <div className="font-semibold break-all">📎 {it.name}</div>
      {(it.state === 'done' || it.state === 'error' || it.state === 'ready') && <button className="btn btn-sm btn-ghost" onClick={onRemove} aria-label={`Убрать ${it.name}`}>✕</button>}
    </div>
  );
  if (it.state === 'reading') return <section className="panel p-4 space-y-2">{head}<p className="muted" role="status">Читаю файл… (договор со сканом — до минуты)</p></section>;
  if (it.state === 'error') return <section className="panel p-4 space-y-2 upload-card-err">{head}<p className="b-err">{it.error}</p></section>;
  if (it.state === 'done' && it.done) {
    const d = it.done;
    return (
      <section className="panel p-4 space-y-2 upload-card-ok">{head}
        {d.amendment && <p className="b-ok font-semibold">✅ Доп. соглашение добавлено — сумма договора изменена: {money(d.amendment.amountBefore, d.amendment.currency)} → {money(d.amendment.amountAfter, d.amendment.currency)}{d.amendment.overpaid ? <span className="b-warn"> · переплата {money(d.amendment.overpaid, d.amendment.currency)}</span> : null}</p>}
        <p className="b-ok font-semibold">{d.created ? '✅ Договор создан в реестре' : d.amendment ? '📎 Файл соглашения — в «Документах» договора' : '✅ Файл прикреплён к договору'}: <Link className="underline" href={`/contracts/${d.id}`}>{d.number ?? 'без номера'}</Link> · {d.supplier}</p>
        {d.created && <p className="muted text-sm">Он появится и в Google Таблице — новой строкой после последнего договора. Файл — в «Документах» договора.</p>}
        {d.mismatch.map((m) => <p key={m} className="b-warn">⚠ {m}</p>)}
        <div className="flex gap-2 flex-wrap"><Link className="btn btn-sm" href={`/contracts/${d.id}`}>Открыть договор</Link><Link className="btn btn-sm" href="/memos">Служебная записка на оплату →</Link></div>
      </section>
    );
  }
  if (!r || !f) return null;
  if (r.extracted.amendmentNo) return <AmendmentCard it={it} head={head} onSave={onSave} canChange={canCreate} />;
  const miss = missing(f);
  const isSpec = !!f.specNo.trim();
  const sure = r.candidates.filter((c) => c.sure);
  return (
    <section className="panel p-4 space-y-3">{head}
      {r.warning && <p className="b-warn">⚠ {r.warning}</p>}
      {it.error && <p className="b-err" role="alert">{it.error}</p>}
      {r.candidates.length > 0 && (
        <div className="space-y-1.5">
          <p className={sure.length ? 'font-medium' : 'b-warn'}>{sure.length ? 'Этот договор уже есть в реестре — прикрепите файл к нему:' : `В реестре есть договор с этим номером, но поставщик другой${f.supplierName ? ` (в файле — ${f.supplierName})` : ''}. Если это он — прикрепите файл:`}</p>
          {r.candidates.map((c) => (
            <button key={c.id} className="btn w-full justify-between" disabled={busy} onClick={() => onSave({ contractId: c.id })}>
              <span className="text-left">📎 Прикрепить к №{c.number ?? '—'} · {c.supplier}</span><span className="tabular-nums">{money(c.amount, c.currency)}</span></button>))}
        </div>)}
      {r.duplicate?.reason === 'file' && <p className="b-warn">⚠ Этот же файл уже загружен{r.duplicate.visible ? <> к договору <Link className="underline" href={`/contracts/${r.duplicate.id}`}>{r.duplicate.number ?? 'договор'}</Link> ({r.duplicate.supplier})</> : ' к договору другого сотрудника'}. Повторно создавать договор не нужно.</p>}
      {r.takenByOther && <p className="b-warn">Договор{f.contractNumber ? ` №${f.contractNumber}` : ''} уже есть в реестре и закреплён за другим сотрудником. Обратитесь к администратору — он может назначить договор вам.</p>}

      <fieldset className="space-y-2" disabled={busy}>
        <legend className="muted text-sm mb-1">{r.candidates.length ? 'Или создайте новый договор по данным файла (проверьте их):' : 'Данные из файла — проверьте и поправьте, если нужно:'}</legend>
        <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2">
          <L label="Номер договора *"><input className="input w-full" value={f.contractNumber} onChange={set('contractNumber')} /></L>
          <L label="Дата договора"><input className="input w-full" type="date" value={f.contractDate} onChange={set('contractDate')} /></L>
          <L label="Спецификация № (если это спецификация)"><input className="input w-full" value={f.specNo} onChange={set('specNo')} placeholder="—" /></L>
          <L label="Дата спецификации"><input className="input w-full" type="date" value={f.specDate} onChange={set('specDate')} disabled={!isSpec} /></L>
          <L label="Поставщик *" wide><input className="input w-full" value={f.supplierName} onChange={set('supplierName')} /></L>
          <L label="ИНН / ПИНФЛ поставщика"><input className="input w-full" inputMode="numeric" value={f.supplierInn} onChange={set('supplierInn')} /></L>
          <L label="Сумма договора *"><MoneyInput className="input w-full" value={f.amount} onChange={(v) => onChange({ ...f!, amount: v })} placeholder="не найдена в файле — впишите" aria-invalid={!f.amount.trim() || undefined} /></L>
          <L label="Валюта *"><select className="input w-full" value={f.currency} onChange={set('currency')}><option value="">—</option>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></L>
          <L label="№ заказа / проект"><input className="input w-full" value={f.orderNo} onChange={set('orderNo')} /></L>
          <L label="Исполнитель (ответственный)"><input className="input w-full" list={`exec-${it.key}`} value={f.executor} onChange={set('executor')} /><datalist id={`exec-${it.key}`}>{(r.executor?.choices ?? []).map((x) => <option key={x} value={x} />)}</datalist></L>
          <L label="Что поставляется" wide><input className="input w-full" value={f.goods} onChange={set('goods')} /></L>
        </div>
        {normAmount(f.amount) && Number(normAmount(f.amount)) > 0 && <p className="text-sm">Сумма: <b className="tabular-nums">{money(normAmount(f.amount)!, f.currency || undefined)}</b></p>}
        {r.extracted.paymentTerms.length > 0 && <p className="text-sm">График оплаты: {r.extracted.paymentTerms.map((t) => `${Number(t.percent)} %${t.label ? ` ${t.label}` : ''}`).join(' → ')}</p>}
        {isSpec && <p className="muted text-xs">В реестре запишется как «Спецификация №{f.specNo} … к договору №{f.contractNumber}».</p>}
      </fieldset>
      <div className="flex gap-2 items-center flex-wrap">
        {canCreate && !r.takenByOther && <button className={sure.length ? 'btn' : 'btn btn-primary'} disabled={busy || miss.length > 0}
          onClick={async () => { if (sure.length && !await confirmDialog('Такой договор уже есть в реестре. Всё равно создать ещё один, отдельный?')) return; onSave({ create: true, ...(sure.length ? { confirmDuplicate: true } : {}) }); }}>{busy ? 'Сохраняю…' : sure.length ? 'Создать отдельный договор' : '➕ Создать договор'}</button>}
        {canCreate && !r.takenByOther && miss.length > 0 && <span className="b-warn text-sm">Заполните: {miss.join(', ')}</span>}
        {!canCreate && <span className="muted text-sm">Создавать договоры может сотрудник с правом «Изменение договоров».</span>}
      </div>
    </section>
  );
}

const ruDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { timeZone: 'UTC' });
/**
 * Файл — доп. соглашение: новый договор из него не создаётся. Показываем найденный договор (или спецификацию) «было → станет»
 * и меняем сумму сразу; можно поправить номер, дату и сумму или только прикрепить файл.
 */
function AmendmentCard({ it, head, onSave, canChange }: { it: Item; head: ReactNode; onSave: (b: { contractId: string; amendment?: AmendBody }) => void; canChange: boolean }) {
  const x = it.read!.extracted, r = it.read!;
  const [no, setNo] = useState(x.amendmentNo === 'б/н' ? '' : x.amendmentNo ?? '');
  const [date, setDate] = useState(x.amendmentDate ?? '');
  const [mode, setMode] = useState<'amount' | 'delta'>(x.amount || !x.amountDelta ? 'amount' : 'delta');
  const [value, setValue] = useState(x.amount ?? x.amountDelta ?? '');
  const busy = it.state === 'saving';
  const v = normAmount(value) ?? '';
  const valid = mode === 'amount' ? /^\d{1,18}(\.\d{1,2})?$/.test(v) && Number(v) > 0 : /^[+-]?\d{1,18}(\.\d{1,2})?$/.test(v) && Number(v) !== 0;
  const target = (c: Candidate) => (valid ? (mode === 'amount' ? Number(v) : Number(c.amount) + Number(v)) : null);
  const body = (): AmendBody => ({ number: no.trim() || null, date: date || null, ...(mode === 'amount' ? { amount: Number(v).toFixed(2) } : { delta: (Number(v) > 0 ? '+' : '') + Number(v).toFixed(2) }) });
  const to = x.specNo ? `спецификации №${x.specNo}${x.contractNumber ? ` к договору №${x.contractNumber}` : ''}` : `договору №${x.contractNumber ?? '—'}`;
  return (
    <section className="panel p-4 space-y-3" aria-label="Доп. соглашение">{head}
      <p className="font-semibold">📑 Доп. соглашение{x.amendmentNo && x.amendmentNo !== 'б/н' ? ` №${x.amendmentNo}` : ''}{x.amendmentDate ? ` от ${ruDate(x.amendmentDate)}` : ''} к {to}{x.supplierName ? ` · ${x.supplierName}` : ''}</p>
      {r.warning && <p className="b-warn">⚠ {r.warning}</p>}
      {it.error && <p className="b-err" role="alert">{it.error}</p>}
      <fieldset className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2" disabled={busy || !canChange}>
        <L label="№ соглашения"><input className="input w-full" value={no} onChange={(e) => setNo(e.target.value)} placeholder="б/н" /></L>
        <L label="Дата соглашения"><input className="input w-full" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></L>
        <L label="Что меняется"><select className="input w-full" value={mode} onChange={(e) => setMode(e.target.value as 'amount' | 'delta')}><option value="amount">Новая сумма договора</option><option value="delta">Изменение суммы (+/−)</option></select></L>
        <L label={mode === 'amount' ? 'Новая сумма *' : 'На сколько * (−5000000 — уменьшить)'}><MoneyInput className="input w-full" signed={mode === 'delta'} aria-label="Новая сумма по соглашению" value={value} onChange={setValue} /></L>
      </fieldset>
      {r.candidates.length > 0 ? (
        <div className="space-y-2">
          <p className="font-medium">{r.candidates.some((c) => c.sure) ? 'Договор найден в реестре:' : 'В реестре есть договор с этим номером, но поставщик другой. Если это он:'}</p>
          {r.candidates.map((c) => { const t = target(c); return (
            <div key={c.id} className="panel p-3 space-y-2">
              <div className="flex justify-between gap-2 flex-wrap"><span>№{c.number ?? '—'} · {c.supplier}</span>
                <span className="tabular-nums">{money(c.amount, c.currency)}{t !== null && <> → <b>{money(t.toFixed(2), c.currency)}</b></>}</span></div>
              <div className="flex gap-2 flex-wrap">
                {canChange && <button className="btn btn-primary" disabled={busy || t === null || t <= 0} onClick={() => onSave({ contractId: c.id, amendment: body() })}>{busy ? 'Сохраняю…' : t !== null ? `✅ Изменить сумму на ${money(t.toFixed(2), c.currency)}` : 'Укажите сумму'}</button>}
                <button className="btn" disabled={busy} onClick={() => onSave({ contractId: c.id })}>📎 Только прикрепить файл</button>
              </div>
            </div>); })}
          {!canChange && <p className="muted text-sm">Менять сумму договора может сотрудник с правом «Изменение договоров» — файл можно прикрепить.</p>}
        </div>
      ) : (
        <p className="b-warn">Договор, к которому относится соглашение, в реестре не найден{r.takenByOther ? ' (он закреплён за другим сотрудником — обратитесь к администратору)' : ''}. Проверьте номер в файле или добавьте соглашение в карточке договора («＋ Доп. соглашение»).</p>
      )}
    </section>
  );
}

function L({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return <label className={`block space-y-0.5 ${wide ? 'sm:col-span-2' : ''}`}><span className="muted text-xs">{label}</span>{children}</label>;
}

/**
 * «Сфотографировать телефоном»: QR-код для телефона (и уведомление на телефоны, где включены уведомления).
 * Компьютер проверяет каждые 2 секунды — пришедший снимок забирается (на сервере не остаётся) и сразу читается.
 */
function ScanFromPhone({ onFiles, onClose }: { onFiles: (f: File[]) => void; onClose: () => void }) {
  const [s, setS] = useState<{ id: string; secret: string; path: string; sent: number } | null>(null);
  const [error, setError] = useState('');
  const [got, setGot] = useState(0);
  const [expired, setExpired] = useState(false);
  const onFilesRef = useRef(onFiles); onFilesRef.current = onFiles;
  useEffect(() => { api<{ id: string; secret: string; path: string; sent: number }>('POST', '/devices/scan').then(setS).catch((e) => setError((e as Error).message)); }, []);
  useEffect(() => {
    if (!s) return;
    let busy = false;
    const t = setInterval(async () => {
      if (busy) return; busy = true;
      try {
        const r = await api<{ expired: boolean; files: { id: string; name: string; mime: string }[] }>('GET', `/devices/scan/${s.id}`);
        const files: File[] = [];
        for (const f of r.files) {
          const res = await fetch(`/api/devices/scan/${s.id}/files/${f.id}/take`, { method: 'POST', credentials: 'same-origin', headers: { 'x-csrf-token': csrfToken() } });
          if (res.ok) files.push(new File([await res.blob()], f.name, { type: f.mime }));
        }
        if (files.length) { setGot((n) => n + files.length); onFilesRef.current(files); }
        if (r.expired) { setExpired(true); clearInterval(t); }
      } catch { /* нет связи — следующая попытка */ } finally { busy = false; }
    }, 2000);
    return () => clearInterval(t);
  }, [s]);
  return (
    <Modal title="Сфотографировать телефоном" onClose={onClose}>
      <div className="scan-phone">
        {error ? <p className="b-err" role="alert">{error}</p> : !s ? <p className="muted">Готовлю QR-код…</p> : (<>
          <p className="text-sm">Наведите камеру телефона на QR-код (или в приложении: меню профиля → «Сканировать QR-код») и сфотографируйте документ.</p>
          <QrCode value={`${location.origin}${s.path}`} label="QR-код для телефона" />
          {s.sent > 0 && <p className="b-ok text-sm">🔔 Уведомление отправлено на телефон — можно просто нажать на него.</p>}
          <p role="status" className={got ? 'b-ok font-semibold' : 'muted text-sm'}>{expired ? 'Время вышло — откройте заново.' : got ? `Получено с телефона: ${got}. Можно снимать ещё.` : 'Жду снимок с телефона…'}</p>
        </>)}
        <button type="button" className="btn" onClick={onClose}>Готово</button>
      </div>
    </Modal>
  );
}
