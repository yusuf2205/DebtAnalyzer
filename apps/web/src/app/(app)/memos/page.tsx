'use client';
import Link from 'next/link';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { DraftOffer, useSharedDraft } from '@/lib/devices';
import { api, money } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { useSession } from '@/lib/session';
import { ContractPicker, Modal, type PickedContract } from '@/lib/ui';
import { confirmDialog, promptDialog } from '@/lib/dialogs';
import { ProfileForm, type Profile } from '@/lib/memo-profile';
import { ToPhone } from '@/lib/devices';

type Memo = {
  id: string; number: string; memoDate: string; contract: { id: string; number: string | null }; supplier: { id: string; name: string };
  amount: string; currency: string; percent: string; stage: string; stageLabel: string; note: string; responsible: string; source: string;
  status: 'ACTIVE' | 'CANCELLED'; requestStatus: string | null; pay: Pay | null; viewUrl: string; mine: boolean;
  approvals: Approval[]; myTurn: boolean;
  lines: { position: number; contract: { id: string; number: string | null }; supplier: { id: string; name: string }; amount: string; currency: string; note: string; requestStatus: string | null; pay: Pay | null }[];
};
type Approval = { step: number; title: string; status: 'WAITING' | 'PENDING' | 'APPROVED' | 'REJECTED'; label: string; approver: string | null; decidedBy: string | null; decidedAt: string | null; reason: string | null };
type ApprovalSettings = { enabled: boolean; steps: { title: string; userId: string | null }[]; users: { id: string; name: string; email: string; role: string }[] };
const dtShort = (s: string) => new Date(s).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Цепочка подписей записки: кто согласовал и когда, чей шаг сейчас. */
function ApprovalChain({ list }: { list: Approval[] }) {
  if (!list.length) return null;
  return (
    <ol className="memo-chain text-xs mt-1 space-y-0.5" aria-label="Согласование">
      {list.map((a) => (
        <li key={a.step} className={a.status === 'APPROVED' ? 'b-ok' : a.status === 'REJECTED' ? 'b-err' : a.status === 'PENDING' ? 'b-warn' : 'muted'}>
          {a.status === 'APPROVED' ? '✓' : a.status === 'REJECTED' ? '✖' : a.status === 'PENDING' ? '⏳' : '·'} {a.title}
          {a.status === 'APPROVED' || a.status === 'REJECTED' ? <> — {a.decidedBy ?? '—'}{a.decidedAt ? `, ${dtShort(a.decidedAt)}` : ''}{a.reason ? `: ${a.reason}` : ''}</> : a.approver ? <span className="muted"> ({a.status === 'PENDING' ? 'ждёт' : 'затем'}: {a.approver})</span> : null}
        </li>))}
    </ol>
  );
}

/** Настройка электронного согласования: шаги (должности из бланка) и кто согласует каждый шаг. */
function ApprovalEditor({ onClose }: { onClose: () => void }) {
  const [a, setA] = useState<ApprovalSettings | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { api<ApprovalSettings>('GET', '/memos/approval').then(setA).catch((e) => setError(e.message)); }, []);
  if (!a) return <Modal title="Согласование записок" onClose={onClose}><p className="muted">{error || 'Загрузка…'}</p></Modal>;
  const save = async () => { try { await api('PUT', '/memos/approval', { enabled: a.enabled, steps: a.steps }); onClose(); } catch (e) { setError((e as Error).message); } };
  return (
    <Modal title="Электронное согласование записок" onClose={onClose}>
      <p className="muted text-sm">Записка проходит подписи по порядку. Каждый согласующий получает её в Telegram с кнопками «Согласовать» и «Отклонить» и видит на этой странице. Бухгалтерия может оплачивать, только когда согласуют все. На бланке рядом с подписью печатается «согласовано» и время.</p>
      <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={a.enabled} onChange={(e) => setA({ ...a, enabled: e.target.checked })} />Включить цепочку согласования</label>
      <p className="muted text-xs">Выключено — записку в Telegram получают все, кто может согласовывать платежи, и согласуют её одной кнопкой.</p>
      <div className="space-y-2">
        {a.steps.map((s, i) => (
          <div key={i} className="flex gap-2 items-center flex-wrap">
            <span className="muted text-xs w-5">{i + 1}.</span>
            <input className="input flex-1" aria-label={`Шаг ${i + 1}: должность`} value={s.title} onChange={(e) => setA({ ...a, steps: a.steps.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)) })} />
            <select className="input w-56" aria-label={`Шаг ${i + 1}: кто согласует`} value={s.userId ?? ''} onChange={(e) => setA({ ...a, steps: a.steps.map((x, j) => (j === i ? { ...x, userId: e.target.value || null } : x)) })}>
              <option value="">— выберите сотрудника —</option>
              {a.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
            <button className="btn" aria-label="Убрать шаг" onClick={() => setA({ ...a, steps: a.steps.filter((_, j) => j !== i) })}>×</button>
          </div>))}
        <button className="btn" onClick={() => setA({ ...a, steps: [...a.steps, { title: '', userId: null }] })}>+ Шаг</button>
      </div>
      <p className="muted text-xs">Должности на бланке должны совпадать с названиями шагов — тогда отметка «согласовано» встанет у нужной подписи.</p>
      {error && <p role="alert" className="b-err text-sm">{error}</p>}
      <div className="flex justify-end gap-2"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" onClick={save}>Сохранить</button></div>
    </Modal>
  );
}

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
type Tg = { botConfigured: boolean; aiConfigured: boolean; botUsername: string | null; links: { id: string; username: string | null; createdAt: string }[]; reminders: boolean };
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
  // Общий черновик записки: выбранный договор, № заказа, своя сумма — продолжить на другом устройстве
  const draft = useSharedDraft(appendTo || initial ? null : 'memo-new', { c, orderNo, custom },
    (v) => { if (v.c) setC(v.c as PickedContract); setOrderNo(String(v.orderNo ?? '')); setCustom(String(v.custom ?? '')); },
    (v) => !v.c && !String(v.orderNo ?? '').trim() && !String(v.custom ?? '').trim());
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
    try { const m = await api<Created & { id: string }>('POST', '/memos', { contractId: c!.id, ...body, ...(orderNo.trim() ? { orderNo: orderNo.trim() } : {}), ...(documentId ? { documentId } : {}), ...(appendTo ? { appendTo: appendTo.id } : {}) }); draft.clear(); onDone(m); onClose(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const lines = file ? extractedLines(file.extracted) : [];
  return (
    <Modal title={appendTo ? `Ещё один договор в записку ${appendTo.number}` : 'Новая служебная записка'} onClose={onClose}>
      <DraftOffer d={draft} />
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
  const toggleReminders = async (enabled: boolean) => { try { await api('PUT', '/memos/telegram/reminders', { enabled }); setTg({ ...tg, reminders: enabled }); } catch (e) { setError((e as Error).message); } };
  return (
    <section className="panel p-4 space-y-2 text-sm">
      <h2 className="font-semibold">Telegram-бот документов</h2>
      {!tg.botConfigured ? <p className="muted">{admin ? 'Бот не настроен на сервере (нужен DOC_BOT_TOKEN — см. docs/RUNBOOK.md). ' : 'Бот пока не подключён. '}Записки можно создавать здесь.</p> : (<>
        <p className="muted">Пришлите боту договор (PDF, Word или фото) — он найдёт договор, посчитает сумму и пришлёт готовую записку со ссылкой для печати.{!tg.aiConfigured && (admin ? ' Сканы и фото читаются только при подключённом ИИ (ANTHROPIC_API_KEY); без него — PDF с текстом и Word.' : ' Лучше присылать PDF или Word: сканы и фото пока не читаются.')}</p>
        {tg.links.length > 0 && <ul>{tg.links.map((l) => <li key={l.id} className="flex items-center gap-2">✅ Привязан{l.username ? ` @${l.username}` : ''} <button className="btn" style={{ padding: '1px 8px' }} onClick={() => unlink(l.id)}>Отвязать</button></li>)}</ul>}
        {tg.links.length > 0 && (
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" className="mt-1" checked={tg.reminders} onChange={(e) => toggleReminders(e.target.checked)} />
            <span><b>{tg.reminders ? '🔔' : '🔕'} Утренние напоминания в Telegram</b> <span className="muted">— по будням в 9:00 бот пишет, что просрочено и что по плану на этой неделе по вашим договорам, с кнопкой «Записка». Нечего напомнить — не пишет. В боте: /remind.</span></span>
          </label>)}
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

const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Выгрузка записок за период: Excel (строка на каждый договор записки) или все записки одним PDF. */
function ExportMemos({ onClose }: { onClose: () => void }) {
  const now = new Date();
  const [from, setFrom] = useState(isoDay(new Date(now.getFullYear(), now.getMonth(), 1)));
  const [to, setTo] = useState(isoDay(now));
  const [status, setStatus] = useState<'ALL' | 'ACTIVE' | 'CANCELLED'>('ALL');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const preset = (f: Date, t: Date) => { setFrom(isoDay(f)); setTo(isoDay(t)); };
  const run = async (format: 'xlsx' | 'pdf') => {
    setBusy(format); setError('');
    try {
      const res = await fetch(`/api/memos/export?${new URLSearchParams({ from, to, status, format })}`, { credentials: 'same-origin' });
      if (!res.ok) { const j = await res.json().catch(() => null); throw new Error(j?.message ?? `Ошибка ${res.status}`); }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url; a.download = `Служебные записки ${from.split('-').reverse().join('.')}–${to.split('-').reverse().join('.')}.${format}`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  return (
    <Modal title="Выгрузить служебные записки за период" onClose={onClose}>
      <div className="flex gap-2 flex-wrap text-sm">
        <button className="btn chip" onClick={() => preset(new Date(now.getFullYear(), now.getMonth(), 1), now)}>Этот месяц</button>
        <button className="btn chip" onClick={() => preset(new Date(now.getFullYear(), now.getMonth() - 1, 1), new Date(now.getFullYear(), now.getMonth(), 0))}>Прошлый месяц</button>
        <button className="btn chip" onClick={() => preset(new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1), now)}>Этот квартал</button>
        <button className="btn chip" onClick={() => preset(new Date(now.getFullYear(), 0, 1), now)}>Этот год</button>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className="text-sm">С даты<input type="date" className="input w-full" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="С даты" /></label>
        <label className="text-sm">По дату<input type="date" className="input w-full" value={to} onChange={(e) => setTo(e.target.value)} aria-label="По дату" /></label>
      </div>
      <label className="text-sm block">Какие записки
        <select className="input w-full" value={status} onChange={(e) => setStatus(e.target.value as typeof status)} aria-label="Какие записки">
          <option value="ALL">Все</option><option value="ACTIVE">Только действующие</option><option value="CANCELLED">Только отменённые</option>
        </select>
      </label>
      <p className="muted text-xs">Excel — строка на каждый договор записки: номер, дата, поставщик, сумма, заявка, сколько оплачено, итог по валютам. PDF — все записки подряд одним файлом (по одному экземпляру), до 300 записок.</p>
      {error && <p role="alert" className="b-err text-sm">{error}</p>}
      <div className="flex gap-2 justify-end">
        <button className="btn" disabled={!!busy || !from || !to} onClick={() => run('pdf')}>{busy === 'pdf' ? 'Готовлю PDF…' : '📄 PDF одним файлом'}</button>
        <button className="btn btn-primary" disabled={!!busy || !from || !to} onClick={() => run('xlsx')}>{busy === 'xlsx' ? 'Готовлю Excel…' : '📊 Excel'}</button>
      </div>
    </Modal>
  );
}

export default function MemosPage() {
  const { can } = useSession();
  const [items, setItems] = useState<Memo[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [initial, setInitial] = useState<PickedContract | null>(null);
  const [editing, setEditing] = useState(false);
  const [approvalCfg, setApprovalCfg] = useState(false);
  const [waiting, setWaiting] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [mine, setMine] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [appendTo, setAppendTo] = useState<AppendTo | null>(null);
  const [error, setError] = useState('');
  // ?q=<номер> — из быстрого поиска: показываем только найденные записки
  const [query, setQuery] = useState<string | null>(null);
  useEffect(() => { const v = new URLSearchParams(window.location.search).get('q'); setQuery(v && v.trim().length >= 2 ? v.trim() : ''); }, []);
  const load = useCallback(() => {
    if (query === null) return;
    api<{ items: Memo[]; waiting: number }>('GET', `/memos${query ? `?q=${encodeURIComponent(query)}` : ''}`).then((r) => { setItems(r.items); setWaiting(r.waiting ?? 0); setError(''); }).catch((e) => setError(e.message));
  }, [query]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load);
  // /memos?contract=<id> — со страницы договора: окно записки открывается сразу с этим договором
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('contract');
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
    api('GET', `/contracts/${id}`).then((c) => { setInitial({ id: c.id, number: c.number, supplier: c.supplier.name, currency: c.currency }); setAdding(true); }).catch(() => undefined);
  }, []);
  // /memos?approve=<id> | ?reject=<id> — из push-уведомления: сразу окно решения по этой записке (один раз)
  const fromPush = useRef(false);
  useEffect(() => {
    if (!items || fromPush.current || !can('payments.view')) return;
    const sp = new URLSearchParams(window.location.search);
    const id = sp.get('reject') ?? sp.get('approve');
    if (!id) return;
    fromPush.current = true;
    history.replaceState(null, '', '/memos');
    const m = items.find((x) => x.id === id);
    if (!m) return;
    if (!m.myTurn) { setError(`По записке ${m.number} решение уже принято или сейчас не ваш шаг.`); return; }
    void (sp.get('reject') ? reject(m) : approve(m));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);
  if (!can('payments.view')) return <p role="alert" className="b-err">Недостаточно прав.</p>;
  const cancel = async (m: Memo) => {
    if (!await confirmDialog(`Отменить записку ${m.number}? Заявка на оплату по ней тоже будет отменена.`)) return;
    try { await api('POST', `/memos/${m.id}/cancel`); load(); } catch (e) { setError((e as Error).message); }
  };
  const approve = async (m: Memo) => {
    if (!await confirmDialog(`Согласовать записку ${m.number}?`)) return;
    try { await api('POST', `/memos/${m.id}/approve`); load(); } catch (e) { setError((e as Error).message); }
  };
  const reject = async (m: Memo) => {
    const reason = await promptDialog(`Отклонить записку ${m.number}. Причина (её увидит автор):`, '');
    if (!reason) return;
    try { await api('POST', `/memos/${m.id}/reject`, { reason }); load(); } catch (e) { setError((e as Error).message); }
  };
  const remove = async (m: Memo) => {
    if (!await confirmDialog(`Удалить записку ${m.number} безвозвратно?\n\nОна исчезнет из списка вместе со своими отменёнными заявками на оплату. Вернуть её будет нельзя.`)) return;
    try { await api('DELETE', `/memos/${m.id}`); load(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="space-y-4">
      <div className="flex justify-between gap-3 flex-wrap items-start">
        <div className="max-w-3xl">
          <h1 className="text-xl font-semibold">Служебные записки</h1>
          <p className="muted">Записка на оплату по договору: сумма считается по графику договора или остатку, вместе с запиской создаётся заявка на оплату. Печать — 3 экземпляра на листе A4.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="btn" onClick={() => setExporting(true)}>⬇ Выгрузить за период</button>
          {can('payments.create') && <button className="btn" onClick={() => setMine(true)}>Мои данные</button>}
          {can('settings.manage') && <button className="btn" onClick={() => setEditing(true)}>Бланк</button>}
          {can('settings.manage') && <button className="btn" onClick={() => setApprovalCfg(true)}>Согласование</button>}
          {can('payments.create') && <button className="btn btn-primary" onClick={() => setAdding(true)}>+ Записка</button>}
        </div>
      </div>
      {created && <p role="status" className="panel p-3 flex gap-2 items-center flex-wrap">
        <span>{created.addedLine ? <>В записку <b>{created.number}</b> добавлен договор (строка {created.addedLine}) — распечатайте её заново.</> : <>Записка <b>{created.number}</b> создана.</>}</span>
        <a href={created.viewUrl} target="_blank" rel="noreferrer">Открыть для печати</a>
        {created.id && <button className="btn" style={{ padding: '2px 10px' }} onClick={() => { setAppendTo({ id: created.id!, number: created.number }); setAdding(true); }}>➕ Добавить ещё договор</button>}</p>}
      {error && <p role="alert" className="b-err">{error}</p>}
      {waiting > 0 && <p role="status" className="panel p-3 b-warn">✍️ Ждут вашего согласования: <b>{waiting}</b> — кнопки «Согласовать» и «Отклонить» у записок ниже (или в Telegram).</p>}
      {query && <p role="status" className="panel p-3 flex gap-3 items-center flex-wrap text-sm"><span>Найдено по «<b>{query}</b>»: {items?.length ?? '…'}</span>
        <button className="btn" style={{ padding: '2px 10px' }} onClick={() => { window.history.replaceState(null, '', '/memos'); setItems(null); setQuery(''); }}>Показать все записки</button></p>}
      {can('payments.create') && !query && <TelegramPanel />}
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
                    <ApprovalChain list={m.approvals ?? []} />
                  </div></td>
                  <td className="text-right num"><div>
                    <div className="tabular-nums whitespace-nowrap font-semibold">{money(m.amount, m.currency)}</div>
                    {m.note && <div className="muted text-xs">{m.note}</div>}
                    {m.status === 'CANCELLED' && <span className="badge b-err">отменена</span>}
                  </div></td>
                  <td><div><span className={`badge ${rt}`}>{rl}</span><PayNote pay={m.pay} amount={m.amount} currency={m.currency} status={m.requestStatus} /></div></td>
                  <td className="text-right memo-act">
                    <div className="memo-btns">
                      {m.myTurn && <button className="btn btn-primary" onClick={() => approve(m)}>✅ Согласовать</button>}
                      {m.myTurn && <button className="btn" onClick={() => reject(m)}>✖ Отклонить</button>}
                      <a className="btn" href={`/api/memos/${m.id}/pdf`} target="_blank" rel="noreferrer">Печать</a>
                      <ToPhone href={`/api/memos/${m.id}/pdf`} name={`Служебная записка ${m.number}.pdf`} className="btn" label="📲" />
                      {m.status === 'ACTIVE' && m.mine && can('payments.create') && <button className="btn" title="Добавить в эту записку ещё один договор" onClick={() => { setAppendTo({ id: m.id, number: m.number }); setAdding(true); }}>+ Договор</button>}
                      {m.status === 'ACTIVE' && can('payments.create') && <button className="btn" onClick={() => cancel(m)}>Отменить</button>}
                      {m.status === 'CANCELLED' && can('memos.delete') && <button className="btn" style={{ color: 'var(--debt)' }} title="Удалить отменённую записку безвозвратно" onClick={() => remove(m)}>Удалить</button>}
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
      {approvalCfg && <ApprovalEditor onClose={() => { setApprovalCfg(false); load(); }} />}
      {mine && <MyMemoData onClose={() => setMine(false)} />}
      {exporting && <ExportMemos onClose={() => setExporting(false)} />}
    </div>
  );
}
