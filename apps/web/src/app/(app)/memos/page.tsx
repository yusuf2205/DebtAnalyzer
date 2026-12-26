'use client';
import Link from 'next/link';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { api, money } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { useSession } from '@/lib/session';
import { ContractPicker, Modal, type PickedContract } from '@/lib/ui';
import { confirmDialog } from '@/lib/dialogs';

type Memo = {
  id: string; number: string; memoDate: string; contract: { id: string; number: string | null }; supplier: { id: string; name: string };
  amount: string; currency: string; percent: string; stage: string; stageLabel: string; note: string; responsible: string; source: string;
  status: 'ACTIVE' | 'CANCELLED'; requestStatus: string | null; pay: Pay | null; viewUrl: string; mine: boolean;
  lines: { position: number; contract: { id: string; number: string | null }; supplier: { id: string; name: string }; amount: string; currency: string; note: string; requestStatus: string | null; pay: Pay | null }[];
};
type Created = { number: string; viewUrl: string; addedLine?: number | null; id?: string };
/** В эту записку добавляется ещё один договор */
type AppendTo = { id: string; number: string };
type Option = { key: 'term' | 'rest'; label: string; percent: string; amount: string; stage: string; recommended: boolean };
type Suggest = {
  contract: { id: string; number: string | null; contractDate: string | null; currency: string; project: string | null; supplier: { name: string; taxId: string | null } };
  amount: string; paid: string; remaining: string; pending: string; paidCount: number; terms: { percent: number; label?: string | null }[]; options: Option[]; reason: string;
  documents: { id: string; filename: string }[];
};
type Extracted = { contractNumber: string | null; contractDate: string | null; supplierName: string | null; supplierInn: string | null; amount: string | null; currency: string | null; goods: string | null; paymentTerms: { percent: number; label: string | null }[] };
type ReadResult = {
  extracted: Extracted; method: 'ai' | 'text' | 'none'; warning: string | null; contract: PickedContract | null; documentId: string | null; mismatch: string[];
  token: string | null; candidates: (PickedContract & { amount: string; sure?: boolean })[]; canCreate?: boolean; takenByOther?: boolean;
};
type Tg = { botConfigured: boolean; aiConfigured: boolean; botUsername: string | null; links: { id: string; username: string | null; createdAt: string }[] };
type Template = { prefix: string; startNumber: number; addressee: string[]; intro: string; signers: { title: string; name: string }[]; copiesPerPage: 1 | 2 | 3; ownInn: string };

/** Сколько по заявке записки уже оплачено: платежи приложения и рост «Оплачено» в Google Таблице */
type Pay = { paid: string; state: 'NONE' | 'PARTIAL' | 'PAID' };
const REQ: Record<string, [string, string]> = { REQUESTED: ['на согласовании', 'b-warn'], APPROVED: ['согласована', 'b-ok'], REJECTED: ['отклонена', 'b-err'], PAID: ['оплачена', 'b-ok'], CANCELLED: ['отменена', 'b-mute'] };
/** Итог по записке: все заявки согласованы/оплачены — «согласована» (зелёная), есть отклонённые — красная, часть согласована — жёлтая полоса. */
const memoState = (m: Memo): { cls: string; badge: [string, string] | null } => {
  if (m.status === 'CANCELLED') return { cls: '', badge: null };
  const st = [m.requestStatus, ...m.lines.map((l) => l.requestStatus)];
  const pays = [m.pay, ...m.lines.map((l) => l.pay)];
  if (st.every((x, i) => x === 'PAID' || pays[i]?.state === 'PAID')) return { cls: 'memo-ok', badge: ['✓ Оплачена', 'ok'] };
  if (pays.some((p) => p && p.state !== 'NONE')) return { cls: 'memo-part', badge: ['Оплачена частично', 'part'] };
  if (st.every((x) => x === 'APPROVED' || x === 'PAID')) return { cls: 'memo-ok', badge: ['✓ Согласована', 'ok'] };
  if (st.some((x) => x === 'REJECTED')) return { cls: 'memo-bad', badge: ['✕ Отклонена', 'bad'] };
  if (st.some((x) => x === 'APPROVED' || x === 'PAID')) return { cls: 'memo-part', badge: ['Согласована частично', 'part'] };
  return { cls: '', badge: null };
};
/** Под статусом заявки: сколько уже оплачено (видно и до того, как финансист отметит заявку оплаченной) */
function PayNote({ pay, amount, currency, status }: { pay: Pay | null; amount: string; currency: string; status: string | null }) {
  if (!pay || status === 'PAID' || status === 'CANCELLED' || status === 'REJECTED') return null;
  if (pay.state === 'PAID') return <div className="text-xs b-ok font-semibold">✓ оплачено</div>;
  if (pay.state === 'PARTIAL') return <div className="text-xs b-warn font-semibold" title="Платежи приложения и рост «Оплачено» в Google Таблице после заявки">оплачено {money(pay.paid, currency)} из {money(amount, currency)}</div>;
  return null;
}
const ruDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { timeZone: 'UTC' });
const pct = (p: string | number) => String(Number(p));

const extractedLines = (x: Extracted) => [
  x.contractNumber && `№ ${x.contractNumber}${x.contractDate ? ` от ${ruDate(x.contractDate)}` : ''}`,
  x.supplierName && `${x.supplierName}${x.supplierInn ? `, ИНН ${x.supplierInn}` : ''}`,
  x.amount && `сумма ${money(x.amount, x.currency ?? undefined)}`,
  x.goods && `товар: ${x.goods}`,
  x.paymentTerms.length > 0 && `график: ${x.paymentTerms.map((t) => `${pct(t.percent)} %${t.label ? ` ${t.label}` : ''}`).join(' → ')}`,
].filter(Boolean) as string[];

/**
 * Новая записка. Можно выбрать договор поиском или загрузить файл договора: система прочитает его, найдёт договор
 * в реестре, прикрепит файл к «Документам» этого договора и возьмёт из него график оплаты для расчёта суммы.
 */
type Profile = { name: string | null; phone: string | null; prefix: string; next: number | null; nextNumber: string | null; complete: boolean; suggestName: string };

/** Мои данные для записок: ФИО и рабочий телефон (поле «Ответственный») и номер, с которого продолжить свою серию. */
function ProfileForm({ p, onSaved, compact }: { p: Profile; onSaved: (p: Profile) => void; compact?: boolean }) {
  const [name, setName] = useState(p.name ?? p.suggestName ?? '');
  const [phone, setPhone] = useState(p.phone ?? '');
  const [start, setStart] = useState(p.nextNumber ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setError('');
    try {
      const body: Record<string, string> = { name, phone };
      if (start.trim() !== (p.nextNumber ?? '')) body.start = start;
      onSaved(await api<Profile>('PUT', '/memos/profile', body));
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="panel p-3 space-y-2 text-sm">
      {compact && <p><b>Перед первой запиской — ваши данные</b> <span className="muted">(спрашиваются один раз, потом меняются в «Мои данные»)</span></p>}
      <label className="block space-y-1"><span className="muted text-xs">ФИО для поля «Ответственный»</span><input className="input w-full" aria-label="ФИО для записок" value={name} onChange={(e) => setName(e.target.value)} placeholder="Адилов Юсуф" /></label>
      <label className="block space-y-1"><span className="muted text-xs">Рабочий телефон</span><input className="input w-full" aria-label="Рабочий телефон" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+998 90 123 45 67" inputMode="tel" /></label>
      <label className="block space-y-1"><span className="muted text-xs">Номер следующей записки (дальше — по порядку)</span><input className="input w-full" aria-label="Номер следующей записки" value={start} onChange={(e) => setStart(e.target.value)} placeholder="CO-3081" /></label>
      {error && <p role="alert" className="b-err">{error}</p>}
      <button className="btn btn-primary" disabled={busy || !name.trim() || !phone.trim() || !start.trim()} onClick={save}>Сохранить</button>
    </div>
  );
}

function MyMemoData({ onClose }: { onClose: () => void }) {
  const [p, setP] = useState<Profile | null>(null);
  useEffect(() => { api<Profile>('GET', '/memos/profile').then(setP).catch(() => undefined); }, []);
  return (
    <Modal title="Мои данные для служебных записок" onClose={onClose}>
      <p className="muted text-sm">ФИО и телефон печатаются в поле «Ответственный». Номера записок у каждого сотрудника свои и идут по порядку.</p>
      {p && <ProfileForm p={p} onSaved={() => onClose()} />}
    </Modal>
  );
}

function NewMemo({ onDone, onClose, initial, appendTo }: { onDone: (m: Created) => void; onClose: () => void; initial?: PickedContract | null; appendTo?: AppendTo | null }) {
  const [c, setC] = useState<PickedContract | null>(initial ?? null);
  const [s, setS] = useState<Suggest | null>(null);
  const [custom, setCustom] = useState('');
  const [orderNo, setOrderNo] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState('');
  const [file, setFile] = useState<ReadResult | null>(null);
  const [documentId, setDocumentId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  useEffect(() => { api<Profile>('GET', '/memos/profile').then(setProfile).catch(() => undefined); }, []);
  const loadSuggest = useCallback((id: string) => api<Suggest>('GET', `/memos/suggest?contractId=${id}`).then((r) => { setS(r); setOrderNo((o) => o || r.contract.project || ''); }).catch((e) => setError(e.message)), []);
  useEffect(() => {
    setS(null); setError('');
    if (c) loadSuggest(c.id);
  }, [c, loadSuggest]);

  const readFile = async (f: File) => {
    setError(''); setReading(`Читаю «${f.name}»…`); setFile(null);
    const fd = new FormData(); fd.append('file', f);
    if (c) fd.append('contractId', c.id);
    try {
      const r = await api<ReadResult>('POST', '/memos/read-file', fd);
      setFile(r);
      if (r.contract) { setDocumentId(r.documentId); if (r.contract.id === c?.id) loadSuggest(r.contract.id); else setC(r.contract); }
    } catch (e) { setError((e as Error).message); } finally { setReading(''); }
  };
  const attach = async (body: { contractId: string } | { create: true }) => {
    setError(''); setBusy(true);
    try {
      const r = await api<{ contract: PickedContract; documentId: string; mismatch: string[] }>('POST', '/memos/attach-file', { token: file!.token, ...body });
      setFile({ ...file!, token: null, candidates: [], contract: r.contract, documentId: r.documentId, mismatch: r.mismatch });
      setDocumentId(r.documentId); setC(r.contract);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const readDoc = async (id: string) => {
    setError(''); setReading('Читаю документ договора…');
    try { const r = await api<{ extracted: Extracted; warning: string | null }>('POST', '/memos/read-document', { documentId: id }); setDocumentId(id); setFile({ extracted: r.extracted, method: 'text', warning: r.warning, contract: c, documentId: id, mismatch: [], token: null, candidates: [] }); if (c) await loadSuggest(c.id); }
    catch (e) { setError((e as Error).message); } finally { setReading(''); }
  };
  const create = async (body: { option: string } | { custom: string }) => {
    setBusy(true); setError('');
    try { const m = await api<Created & { id: string }>('POST', '/memos', { contractId: c!.id, ...body, ...(orderNo.trim() ? { orderNo: orderNo.trim() } : {}), ...(documentId ? { documentId } : {}), ...(appendTo ? { appendTo: appendTo.id } : {}) }); onDone(m); onClose(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const lines = file ? extractedLines(file.extracted) : [];
  return (
    <Modal title={appendTo ? `Ещё один договор в записку ${appendTo.number}` : 'Новая служебная записка'} onClose={onClose}>
      {appendTo && <p className="muted text-sm">Договор будет добавлен в записку {appendTo.number} отдельной строкой со своей заявкой на оплату; поставщик может быть другим. Записка перевыпустится — распечатайте её заново.</p>}
      <div className="panel p-3 space-y-2 text-sm" style={{ borderStyle: 'dashed' }}
        onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) readFile(f); }}>
        <input ref={fileRef} type="file" hidden accept=".pdf,.docx,.jpg,.jpeg,.png" aria-label="Файл договора" onChange={(e) => { const f = e.target.files?.[0]; if (f) readFile(f); e.target.value = ''; }} />
        <div className="flex items-center gap-2 flex-wrap">
          <button className="btn" disabled={!!reading || busy} onClick={() => fileRef.current?.click()}>📄 Загрузить договор</button>
          <span className="muted text-xs">PDF, Word или фото — данные для записки возьмутся из файла, а файл прикрепится к договору</span>
        </div>
        {reading && <p className="muted" role="status">{reading}</p>}
        {file && (<>
          {file.warning && <p className="b-warn">⚠ {file.warning}</p>}
          {lines.length > 0 ? <div><span className="muted">Из файла:</span><ul className="list-disc pl-5">{lines.map((l) => <li key={l}>{l}</li>)}</ul></div> : <p className="muted">Из файла ничего не прочитано — выберите договор поиском.</p>}
          {file.contract && file.documentId && <p className="b-ok">📎 Файл прикреплён к договору №{file.contract.number ?? '—'} ({file.contract.supplier})</p>}
          {file.mismatch.map((m) => <p key={m} className="b-warn">⚠ {m}</p>)}
          {file.token && file.candidates.length > 0 && (<div className="space-y-1"><p className={file.candidates.every((k) => !k.sure) ? 'b-warn' : ''}>{file.candidates.every((k) => !k.sure)
              ? `В реестре есть договор с этим номером, но поставщик другой${file.extracted.supplierName ? ` (в файле — ${file.extracted.supplierName})` : ''}. Если это он — выберите:`
              : 'Нашлось несколько договоров — выберите нужный:'}</p>
            {file.candidates.map((k) => <button key={k.id} className="btn w-full justify-between" disabled={busy} onClick={() => attach({ contractId: k.id })}><span>№{k.number} · {k.supplier}</span><span className="tabular-nums">{money(k.amount, k.currency)}</span></button>)}</div>)}
          {file.token && !file.candidates.length && (<div className="space-y-1">
            {file.takenByOther
              ? <p className="b-warn">Договор{file.extracted.contractNumber ? ` №${file.extracted.contractNumber}` : ''} уже есть в реестре и закреплён за другим сотрудником. Обратитесь к администратору.</p>
              : <p className="b-warn">Договор{file.extracted.contractNumber ? ` №${file.extracted.contractNumber}` : ''} не найден в реестре. Выберите его поиском ниже{file.canCreate ? ' или создайте по данным файла' : ''}.</p>}
            {file.canCreate && <button className="btn" disabled={busy} onClick={() => attach({ create: true })}>➕ Создать договор из файла</button>}</div>)}
        </>)}
      </div>
      <label className="block space-y-1"><span className="muted text-xs">Договор</span><ContractPicker value={c} onChange={(v) => { if (file?.token && v) { attach({ contractId: v.id }); return; } setC(v); setDocumentId(null); }} autoFocus={!initial} /></label>
      {s && (
        <div className="space-y-2 text-sm">
          <div className="panel p-3 space-y-0.5">
            <div>Сумма договора: <b className="tabular-nums">{money(s.amount, s.contract.currency)}</b></div>
            <div>Оплачено: <span className="tabular-nums">{money(s.paid, s.contract.currency)}</span> <span className="muted">(оплат: {s.paidCount})</span></div>
            {Number(s.pending) > 0 && <div>Уже в заявках: <span className="tabular-nums">{money(s.pending, s.contract.currency)}</span></div>}
            <div>Остаток к оплате: <b className="tabular-nums">{money(s.remaining, s.contract.currency)}</b></div>
            {s.terms.length > 0 && <div className="muted">График: {s.terms.map((t) => `${pct(t.percent)} %${t.label ? ` ${t.label}` : ''}`).join(' → ')}</div>}
            {!s.terms.length && !file && s.documents.length > 0 && <div className="flex gap-2 items-center flex-wrap pt-1"><span className="muted">Графика оплаты нет.</span>
              <button className="btn" style={{ padding: '2px 10px' }} disabled={!!reading} onClick={() => readDoc(s.documents[0]!.id)}>Взять из «{s.documents[0]!.filename}»</button></div>}
          </div>
          <p className="muted">{s.reason}</p>
          {profile && !profile.complete && <ProfileForm p={profile} compact onSaved={setProfile} />}
          {profile?.complete && <p className="muted text-xs">{appendTo ? `В записку ${appendTo.number}` : `Записка ${profile.nextNumber}`} · Ответственный: {profile.name}, {profile.phone}</p>}
          <label className="block space-y-1"><span className="muted text-xs">№ заказа/проект</span><input className="input w-full" value={orderNo} onChange={(e) => setOrderNo(e.target.value)} /></label>
          {s.options.map((o) => (
            <button key={o.key} className={`btn w-full justify-between ${o.recommended ? 'btn-primary' : ''}`} disabled={busy || !profile?.complete} onClick={() => create({ option: o.key })}>
              <span>{o.label}: {pct(o.percent)} %</span><b className="tabular-nums">{money(o.amount, s.contract.currency)}</b>
            </button>))}
          {s.options.length > 0 && (
            <div className="flex gap-2">
              <input className="input flex-1" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Свой процент (30%) или сумма (15 000 000)" />
              <button className="btn" disabled={!custom.trim() || busy || !profile?.complete} onClick={() => create({ custom: custom.trim() })}>Создать</button>
            </div>)}
        </div>)}
      {error && <p role="alert" className="b-err text-sm">{error}</p>}
    </Modal>
  );
}

function TelegramPanel() {
  const { can } = useSession();
  const admin = can('settings.manage');
  const [tg, setTg] = useState<Tg | null>(null);
  const [code, setCode] = useState<{ code: string; deepLink: string | null; botUsername: string | null } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => { api<Tg>('GET', '/memos/telegram').then(setTg).catch((e) => setError(e.message)); }, []);
  useEffect(() => { load(); }, [load]);
  if (!tg) return null;
  const link = async () => { try { setCode(await api('POST', '/memos/telegram/link')); } catch (e) { setError((e as Error).message); } };
  const unlink = async (id: string) => { if (!await confirmDialog('Отвязать этот Telegram?')) return; try { await api('DELETE', `/memos/telegram/${id}`); load(); } catch (e) { setError((e as Error).message); } };
  return (
    <section className="panel p-4 space-y-2 text-sm">
      <h2 className="font-semibold">Telegram-бот документов</h2>
      {!tg.botConfigured ? <p className="muted">{admin ? 'Бот не настроен на сервере (нужен DOC_BOT_TOKEN — см. docs/RUNBOOK.md). ' : 'Бот пока не подключён. '}Записки можно создавать здесь.</p> : (<>
        <p className="muted">Пришлите боту договор (PDF, Word или фото) — он найдёт договор, посчитает сумму и пришлёт готовую записку со ссылкой для печати.{!tg.aiConfigured && (admin ? ' Сканы и фото читаются только при подключённом ИИ (ANTHROPIC_API_KEY); без него — PDF с текстом и Word.' : ' Лучше присылать PDF или Word: сканы и фото пока не читаются.')}</p>
        {tg.links.length > 0 && <ul>{tg.links.map((l) => <li key={l.id} className="flex items-center gap-2">✅ Привязан{l.username ? ` @${l.username}` : ''} <button className="btn" style={{ padding: '1px 8px' }} onClick={() => unlink(l.id)}>Отвязать</button></li>)}</ul>}
        {code ? (
          <p>{code.deepLink ? <>Откройте ссылку в Telegram: <a href={code.deepLink} target="_blank" rel="noreferrer">{code.deepLink}</a> и нажмите «Start».</> : <>Отправьте боту команду: <code>/start {code.code}</code></>} <span className="muted">Код действует 15 минут.</span></p>
        ) : <button className="btn" onClick={link}>{tg.links.length ? 'Подключить ещё один Telegram' : 'Подключить Telegram'}</button>}
      </>)}
      {error && <p role="alert" className="b-err">{error}</p>}
    </section>
  );
}

function TemplateEditor({ onClose }: { onClose: () => void }) {
  const [t, setT] = useState<Template | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { api<Template>('GET', '/memos/template').then(setT).catch((e) => setError(e.message)); }, []);
  if (!t) return <Modal title="Бланк записки" onClose={onClose}><p className="muted">{error || 'Загрузка…'}</p></Modal>;
  const save = async () => { try { await api('PUT', '/memos/template', t); onClose(); } catch (e) { setError((e as Error).message); } };
  return (
    <Modal title="Бланк служебной записки" onClose={onClose}>
      <div className="grid grid-cols-3 gap-2">
        <label className="block space-y-1"><span className="muted text-xs">Префикс номера</span><input className="input w-full" value={t.prefix} onChange={(e) => setT({ ...t, prefix: e.target.value })} /></label>
        <label className="block space-y-1"><span className="muted text-xs">Начать с номера</span><input className="input w-full" type="number" value={t.startNumber} onChange={(e) => setT({ ...t, startNumber: Number(e.target.value) })} /></label>
        <label className="block space-y-1"><span className="muted text-xs">Копий на листе</span><select className="input w-full" value={t.copiesPerPage} onChange={(e) => setT({ ...t, copiesPerPage: Number(e.target.value) as 1 | 2 | 3 })}>{[1, 2, 3].map((n) => <option key={n}>{n}</option>)}</select></label>
      </div>
      <label className="block space-y-1"><span className="muted text-xs">ИНН нашей компании (бот не примет его за ИНН поставщика)</span><input className="input w-full" inputMode="numeric" maxLength={9} value={t.ownInn ?? ''} onChange={(e) => setT({ ...t, ownInn: e.target.value.replace(/\D/g, '') })} /></label>
      <label className="block space-y-1"><span className="muted text-xs">Кому (каждая строка — отдельно)</span><textarea className="input w-full" rows={3} value={t.addressee.join('\n')} onChange={(e) => setT({ ...t, addressee: e.target.value.split('\n') })} /></label>
      <label className="block space-y-1"><span className="muted text-xs">Текст просьбы</span><textarea className="input w-full" rows={2} value={t.intro} onChange={(e) => setT({ ...t, intro: e.target.value })} /></label>
      <div className="space-y-1"><span className="muted text-xs">Подписи (должность — фамилия)</span>
        {t.signers.map((s, i) => (
          <div key={i} className="flex gap-2">
            <input className="input flex-1" value={s.title} onChange={(e) => setT({ ...t, signers: t.signers.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)) })} />
            <input className="input w-40" value={s.name} onChange={(e) => setT({ ...t, signers: t.signers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            <button className="btn" style={{ padding: '4px 9px' }} aria-label="Поднять подпись выше" title="Выше" disabled={i === 0} onClick={() => { const a = [...t.signers]; [a[i - 1], a[i]] = [a[i]!, a[i - 1]!]; setT({ ...t, signers: a }); }}>↑</button>
            <button className="btn" style={{ padding: '4px 9px' }} aria-label="Опустить подпись ниже" title="Ниже" disabled={i === t.signers.length - 1} onClick={() => { const a = [...t.signers]; [a[i + 1], a[i]] = [a[i]!, a[i + 1]!]; setT({ ...t, signers: a }); }}>↓</button>
            <button className="btn" aria-label="Убрать подпись" onClick={() => setT({ ...t, signers: t.signers.filter((_, j) => j !== i) })}>×</button>
          </div>))}
        <button className="btn" onClick={() => setT({ ...t, signers: [...t.signers, { title: '', name: '' }] })}>+ Подпись</button>
      </div>
      {error && <p role="alert" className="b-err text-sm">{error}</p>}
      <div className="flex justify-end gap-2"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" onClick={save}>Сохранить</button></div>
    </Modal>
  );
}

export default function MemosPage() {
  const { can } = useSession();
  const [items, setItems] = useState<Memo[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [initial, setInitial] = useState<PickedContract | null>(null);
  const [editing, setEditing] = useState(false);
  const [mine, setMine] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [appendTo, setAppendTo] = useState<AppendTo | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => { api<{ items: Memo[] }>('GET', '/memos').then((r) => { setItems(r.items); setError(''); }).catch((e) => setError(e.message)); }, []);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load);
  // /memos?contract=<id> — со страницы договора: окно записки открывается сразу с этим договором
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('contract');
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
    api('GET', `/contracts/${id}`).then((c) => { setInitial({ id: c.id, number: c.number, supplier: c.supplier.name, currency: c.currency }); setAdding(true); }).catch(() => undefined);
  }, []);
  if (!can('payments.view')) return <p role="alert" className="b-err">Недостаточно прав.</p>;
  const cancel = async (m: Memo) => {
    if (!await confirmDialog(`Отменить записку ${m.number}? Заявка на оплату по ней тоже будет отменена.`)) return;
    try { await api('POST', `/memos/${m.id}/cancel`); load(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="space-y-4">
      <div className="flex justify-between gap-3 flex-wrap items-start">
        <div className="max-w-3xl">
          <h1 className="text-xl font-semibold">Служебные записки</h1>
          <p className="muted">Записка на оплату по договору: сумма считается по графику договора или остатку, вместе с запиской создаётся заявка на оплату. Печать — 3 экземпляра на листе A4.</p>
        </div>
        <div className="flex gap-2">
          {can('payments.create') && <button className="btn" onClick={() => setMine(true)}>Мои данные</button>}
          {can('settings.manage') && <button className="btn" onClick={() => setEditing(true)}>Бланк</button>}
          {can('payments.create') && <button className="btn btn-primary" onClick={() => setAdding(true)}>+ Записка</button>}
        </div>
      </div>
      {created && <p role="status" className="panel p-3 flex gap-2 items-center flex-wrap">
        <span>{created.addedLine ? <>В записку <b>{created.number}</b> добавлен договор (строка {created.addedLine}) — распечатайте её заново.</> : <>Записка <b>{created.number}</b> создана.</>}</span>
        <a href={created.viewUrl} target="_blank" rel="noreferrer">Открыть для печати</a>
        {created.id && <button className="btn" style={{ padding: '2px 10px' }} onClick={() => { setAppendTo({ id: created.id!, number: created.number }); setAdding(true); }}>➕ Добавить ещё договор</button>}</p>}
      {error && <p role="alert" className="b-err">{error}</p>}
      {can('payments.create') && <TelegramPanel />}
      <section className="panel p-4">
        {!items ? <p className="muted">Загрузка…</p> : !items.length ? <p className="muted">Записок пока нет.</p> : (
          <table className="tbl tbl-fit memo-tbl">
            <thead><tr className="text-left muted text-xs"><th className="py-1">№ и дата</th><th>Договор и поставщик</th><th className="text-right">Сумма</th><th>Заявка</th><th /></tr></thead>
            <tbody>{items.map((m) => {
              const [rl, rt] = m.requestStatus ? REQ[m.requestStatus] ?? [m.requestStatus, ''] : ['—', ''];
              const ms = memoState(m);
              return (
                <Fragment key={m.id}>
                <tr className={`border-t memo-row ${ms.cls}`} style={{ borderColor: 'var(--border)', opacity: m.status === 'CANCELLED' ? 0.55 : 1 }}>
                  <td className="py-1.5 memo-no">
                    <div className="font-semibold whitespace-nowrap">{m.number}{m.source === 'BOT' && <span className="muted text-xs font-normal" title="Создана в Telegram"> · бот</span>}</div>
                    <div className="muted text-xs whitespace-nowrap">{ruDate(m.memoDate)}</div>
                    {ms.badge && <div className="mt-0.5"><span className={`memo-state ${ms.badge[1]}`}>{ms.badge[0]}</span></div>}
                  </td>
                  <td><div>
                    <Link className="underline" href={`/contracts/${m.contract.id}`}>{m.contract.number ?? 'договор'}</Link>
                    <div className="muted text-xs">{m.supplier.name}</div>
                  </div></td>
                  <td className="text-right num"><div>
                    <div className="tabular-nums whitespace-nowrap font-semibold">{money(m.amount, m.currency)}</div>
                    {m.note && <div className="muted text-xs">{m.note}</div>}
                    {m.status === 'CANCELLED' && <span className="badge b-err">отменена</span>}
                  </div></td>
                  <td><div><span className={`badge ${rt}`}>{rl}</span><PayNote pay={m.pay} amount={m.amount} currency={m.currency} status={m.requestStatus} /></div></td>
                  <td className="text-right memo-act">
                    <div className="memo-btns">
                      <a className="btn" href={`/api/memos/${m.id}/pdf`} target="_blank" rel="noreferrer">Печать</a>
                      {m.status === 'ACTIVE' && m.mine && can('payments.create') && <button className="btn" title="Добавить в эту записку ещё один договор" onClick={() => { setAppendTo({ id: m.id, number: m.number }); setAdding(true); }}>+ Договор</button>}
                      {m.status === 'ACTIVE' && can('payments.create') && <button className="btn" onClick={() => cancel(m)}>Отменить</button>}
                    </div>
                  </td>
                </tr>
                {m.lines.map((l) => { const [ll, lt] = l.requestStatus ? REQ[l.requestStatus] ?? [l.requestStatus, ''] : ['—', ''];
                  return (
                  <tr key={`${m.id}-${l.position}`} className={`memo-row ${ms.cls}`} style={{ opacity: m.status === 'CANCELLED' ? 0.55 : 1 }}>
                    <td className="py-1 muted text-xs text-right pr-2">{l.position}.</td>
                    <td><div>
                      <Link className="underline" href={`/contracts/${l.contract.id}`}>{l.contract.number ?? 'договор'}</Link>
                      <div className="muted text-xs">{l.supplier.name}</div>
                    </div></td>
                    <td className="text-right num"><div>
                      <div className="tabular-nums whitespace-nowrap font-semibold">{money(l.amount, l.currency)}</div>
                      {l.note && <div className="muted text-xs">{l.note}</div>}
                    </div></td>
                    <td><div><span className={`badge ${lt}`}>{ll}</span><PayNote pay={l.pay} amount={l.amount} currency={l.currency} status={l.requestStatus} /></div></td><td />
                  </tr>); })}
                </Fragment>);
            })}</tbody>
          </table>)}
      </section>
      {adding && <NewMemo initial={initial} appendTo={appendTo} onDone={(m) => { setCreated(m); load(); }} onClose={() => { setAdding(false); setInitial(null); setAppendTo(null); }} />}
      {editing && <TemplateEditor onClose={() => setEditing(false)} />}
      {mine && <MyMemoData onClose={() => setMine(false)} />}
    </div>
  );
}
