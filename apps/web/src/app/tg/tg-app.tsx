'use client';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, setBearer, setCsrf } from '@/lib/api';
import { Icon, type IconName } from '@/lib/icons';

/**
 * Мини-приложение Telegram (кнопка «Приложение» в боте документов). Вход — по подписи Telegram (initData), без пароля:
 * пользователь найден по привязке бота. Всё, что умеют команды бота, и больше: поиск «как угодно», карточка договора
 * со служебной запиской и сроком оплаты, долги, план недели, мои записки, папки поставщиков в Google Drive, «Исполнитель», мои данные.
 */

type Tg = {
  initData: string; colorScheme?: 'light' | 'dark'; ready: () => void; expand: () => void; openLink: (u: string) => void;
  BackButton: { show: () => void; hide: () => void; onClick: (f: () => void) => void; offClick: (f: () => void) => void };
  HapticFeedback?: { impactOccurred: (s: string) => void; notificationOccurred: (s: string) => void };
};
const tgApp = (): Tg | null => (typeof window !== 'undefined' ? ((window as unknown as { Telegram?: { WebApp?: Tg } }).Telegram?.WebApp ?? null) : null);
const haptic = (kind: 'light' | 'success' | 'error' = 'light') => { const h = tgApp()?.HapticFeedback; try { if (kind === 'light') h?.impactOccurred('light'); else h?.notificationOccurred(kind); } catch { /* старый клиент */ } };
/** Ссылки (Google Drive, PDF записки, сайт) — во внешнем браузере/приложении Drive, мини-приложение остаётся открытым. */
const openExternal = (url: string) => { const t = tgApp(); if (t?.openLink) t.openLink(url); else window.open(url, '_blank', 'noopener'); };

const num = (v: string | number) => Number(v).toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const sum = (t: { currency: string; amount: string }[]) => (t.length ? t.map((x) => `${num(x.amount)} ${x.currency}`).join(' + ') : '0');
const dateRu = (iso: string | null | undefined) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : '');
const shownNo = (n: string | null) => (n ?? '—').replace(/^\s*(?:договор|счет\s*-?\s*договор|счёт\s*-?\s*договор)\s*/i, '').replace(/^№\s*/, '').replace(/\s+/g, ' ').trim() || '—';

interface User { id: string; name: string; permissions: string[]; mustChangePassword: boolean }
type View = { v: 'home' } | { v: 'search'; q?: string } | { v: 'contract'; id: string } | { v: 'debt' } | { v: 'week' } | { v: 'memos' } | { v: 'folders' } | { v: 'settings'; note?: string };
interface Found { id: string; number: string | null; contractDate: string | null; supplier: { id: string; name: string }; goods: string | null; currency: string; amount: string; paid: string; debt: string }

// ───────── мелкие элементы ─────────
const Card = ({ children, onClick, className = '' }: { children: ReactNode; onClick?: () => void; className?: string }) => (
  <div onClick={onClick} role={onClick ? 'button' : undefined} className={`rounded-2xl p-3.5 ${onClick ? 'cursor-pointer active:scale-[.99] transition-transform' : ''} ${className}`}
    style={{ background: 'var(--panel)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-sm)' }}>{children}</div>
);
const Btn = ({ children, onClick, kind = 'primary', disabled, icon }: { children: ReactNode; onClick: () => void; kind?: 'primary' | 'soft' | 'ghost'; disabled?: boolean; icon?: IconName }) => (
  <button type="button" disabled={disabled} onClick={() => { haptic(); onClick(); }} className="w-full rounded-xl px-4 py-3 text-[15px] font-semibold flex items-center justify-center gap-2 disabled:opacity-50 active:scale-[.98] transition-transform"
    style={kind === 'primary' ? { background: 'var(--accent)', color: 'var(--on-accent)' } : kind === 'soft' ? { background: 'var(--accent-soft)', color: 'var(--text)' } : { background: 'transparent', color: 'var(--accent)', border: '1px solid var(--border)' }}>
    {icon && <Icon name={icon} size={18} />}{children}
  </button>
);
const Muted = ({ children }: { children: ReactNode }) => <div className="text-[13px]" style={{ color: 'var(--muted)' }}>{children}</div>;
const Title = ({ children, sub }: { children: ReactNode; sub?: ReactNode }) => (
  <div className="mb-3"><div className="text-xl font-bold tracking-tight">{children}</div>{sub && <Muted>{sub}</Muted>}</div>
);
const Spinner = () => <div className="py-10 flex justify-center"><div className="h-7 w-7 rounded-full border-2 animate-spin" style={{ borderColor: 'var(--border)', borderTopColor: 'var(--accent)' }} /></div>;
const Empty = ({ children }: { children: ReactNode }) => <div className="py-10 text-center text-[14px]" style={{ color: 'var(--muted)' }}>{children}</div>;
const ErrorBox = ({ text }: { text: string }) => <div className="rounded-xl p-3 text-[14px]" style={{ background: 'var(--t-rose)', color: 'var(--text)' }}>⚠ {text}</div>;
const errText = (e: unknown) => (e instanceof Error ? e.message : 'Ошибка');

function SearchBox({ value, onChange, placeholder, autoFocus }: { value: string; onChange: (v: string) => void; placeholder: string; autoFocus?: boolean }) {
  return (
    <label className="flex items-center gap-2 rounded-xl px-3 py-2.5 mb-3" style={{ background: 'var(--panel)', border: '1px solid var(--border)' }}>
      <span style={{ color: 'var(--muted)' }}><Icon name="search" /></span>
      <input autoFocus={autoFocus} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} enterKeyHint="search"
        className="flex-1 bg-transparent outline-none text-[16px]" style={{ color: 'var(--text)' }} />
      {value && <button type="button" onClick={() => onChange('')} style={{ color: 'var(--muted)' }} aria-label="Очистить"><Icon name="close" size={16} /></button>}
    </label>
  );
}

/** Запрос с задержкой (пока печатают) и отменой устаревших ответов. */
function useLoad<T>(url: string | null, delay = 0) {
  const [data, setData] = useState<T | null>(null), [err, setErr] = useState(''), [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const reload = useCallback(() => {
    const my = ++seq.current;
    if (!url) { setData(null); setLoading(false); return; }
    setLoading(true); setErr('');
    const t = setTimeout(() => {
      api<T>('GET', url).then((d) => { if (my === seq.current) setData(d); }).catch((e) => { if (my === seq.current) setErr(errText(e)); }).finally(() => { if (my === seq.current) setLoading(false); });
    }, delay);
    return () => clearTimeout(t);
  }, [url, delay]);
  useEffect(() => reload(), [reload]);
  return { data, err, loading, reload };
}

// ───────── приложение ─────────
export function TgApp() {
  const [user, setUser] = useState<User | null>(null);
  const [fatal, setFatal] = useState('');
  const [stack, setStack] = useState<View[]>([{ v: 'home' }]);
  const view = stack[stack.length - 1]!;
  const go = useCallback((v: View) => { haptic(); setStack((s) => [...s, v]); window.scrollTo(0, 0); }, []);
  const back = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);
  const can = useCallback((p: string) => !!user?.permissions.includes(p), [user]);

  // Вход по подписи Telegram
  useEffect(() => {
    let tries = 0;
    const start = async () => {
      const t = tgApp();
      const fromHash = new URLSearchParams(location.hash.slice(1)).get('tgWebAppData');
      const initData = t?.initData || fromHash || '';
      if (!initData) {
        if (tries++ < 30) { setTimeout(start, 100); return; }   // скрипт Telegram ещё грузится
        setFatal('Откройте приложение из Telegram: в боте — кнопка «Приложение» или команда /app.');
        return;
      }
      try { t?.ready(); t?.expand(); } catch { /* вне Telegram */ }
      if (t?.colorScheme === 'dark') document.documentElement.classList.add('dark');
      else if (t?.colorScheme === 'light') document.documentElement.classList.add('light');
      try {
        const r = await api<{ token: string; user: User & { csrfToken: string } }>('POST', '/tg/auth', { initData });
        setBearer(r.token); setCsrf(r.user.csrfToken); setUser(r.user);
        if (r.user.mustChangePassword) setFatal('Сначала смените пароль на сайте — после этого приложение заработает.');
      } catch (e) { setFatal(errText(e)); }
    };
    start();
  }, []);

  // Кнопка «Назад» Telegram
  useEffect(() => {
    const t = tgApp();
    if (!t?.BackButton) return;
    if (stack.length > 1) { t.BackButton.show(); t.BackButton.onClick(back); } else t.BackButton.hide();
    return () => { try { t.BackButton.offClick(back); } catch { /* */ } };
  }, [stack.length, back]);

  if (fatal) return <Shell><div className="pt-16 text-center"><div className="text-4xl mb-3">🔒</div><div className="text-[15px]">{fatal}</div></div></Shell>;
  if (!user) return <Shell><Spinner /></Shell>;

  return (
    <Shell>
      {stack.length > 1 && !tgApp()?.BackButton && <button type="button" onClick={back} className="mb-2 text-[14px]" style={{ color: 'var(--accent)' }}>← Назад</button>}
      {view.v === 'home' && <Home user={user} can={can} go={go} />}
      {view.v === 'search' && <Search initial={view.q ?? ''} go={go} />}
      {view.v === 'contract' && <Contract id={view.id} can={can} go={go} />}
      {view.v === 'debt' && <Debt go={go} />}
      {view.v === 'week' && <Week go={go} />}
      {view.v === 'memos' && <Memos go={go} />}
      {view.v === 'folders' && <Folders />}
      {view.v === 'settings' && <Settings note={view.note} can={can} />}
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return <main className="min-h-screen px-3.5 pt-3 pb-10 max-w-xl mx-auto" style={{ background: 'var(--bg)', color: 'var(--text)' }}>{children}</main>;
}

// ───────── Главная ─────────
interface HomeData {
  name: string; appUrl: string | null; executor: string | null;
  debt?: { contracts: number; suppliers: number; totals: { currency: string; amount: string }[] };
  week?: { label: string; count: number; totals: { currency: string; amount: string }[] };
  memos?: { id: string; number: string; memoDate: string; supplier: string; totals: { currency: string; amount: string }[]; url: string; status: string; requestStatus: string | null }[];
}
function Home({ user, can, go }: { user: User; can: (p: string) => boolean; go: (v: View) => void }) {
  const { data } = useLoad<HomeData>('/tg/home');
  const tiles: { icon: IconName; label: string; hint: string; v: View; perm: string }[] = [
    { icon: 'search', label: 'Найти договор', hint: 'номер, поставщик, ИНН, товар', v: { v: 'search' }, perm: 'contracts.view' },
    { icon: 'payments', label: 'Долги', hint: 'по поставщикам', v: { v: 'debt' }, perm: 'contracts.view' },
    { icon: 'calendar', label: 'План недели', hint: 'что платим', v: { v: 'week' }, perm: 'plans.view' },
    { icon: 'memo', label: 'Мои записки', hint: 'статус и печать', v: { v: 'memos' }, perm: 'payments.view' },
    { icon: 'folder', label: 'Папки Drive', hint: 'документы поставщиков', v: { v: 'folders' }, perm: 'contracts.view' },
    { icon: 'user', label: 'Настройки', hint: 'исполнитель, мои данные', v: { v: 'settings' }, perm: 'payments.create' },
  ];
  return (
    <>
      <div className="mb-4 mt-1"><div className="text-[22px] font-bold tracking-tight">Здравствуйте, {user.name}!</div><Muted>Procurement Finance</Muted></div>
      <div onClick={() => go({ v: 'search' })} role="button"><SearchBox value="" onChange={() => go({ v: 'search' })} placeholder="Найти: Шариф стил, 1241Ш, арматура…" /></div>
      <div className="grid grid-cols-2 gap-2.5 mb-4">
        {data?.debt && <Card onClick={() => go({ v: 'debt' })} className="col-span-2">
          <Muted>Общий долг поставщикам</Muted>
          <div className="text-[20px] font-bold mt-0.5" style={{ color: 'var(--debt)' }}>{sum(data.debt.totals)}</div>
          <Muted>договоров: {data.debt.contracts} · поставщиков: {data.debt.suppliers}</Muted>
        </Card>}
        {data?.week && <Card onClick={() => go({ v: 'week' })} className="col-span-2">
          <Muted>📅 {data.week.label}</Muted>
          <div className="text-[17px] font-semibold mt-0.5" style={{ color: 'var(--plan)' }}>{data.week.count ? sum(data.week.totals) : 'платежей по плану нет'}</div>
          {data.week.count > 0 && <Muted>платежей: {data.week.count}</Muted>}
        </Card>}
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        {tiles.filter((t) => can(t.perm)).map((t) => (
          <Card key={t.label} onClick={() => go(t.v)}>
            <div className="h-9 w-9 rounded-xl grid place-items-center mb-2" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}><Icon name={t.icon} size={20} /></div>
            <div className="font-semibold text-[15px] leading-tight">{t.label}</div><Muted>{t.hint}</Muted>
          </Card>
        ))}
      </div>
      {!!data?.memos?.length && <>
        <div className="mt-5 mb-2 font-semibold">Последние записки</div>
        <div className="space-y-2">{data.memos.map((m) => <MemoRow key={m.id} m={m} />)}</div>
      </>}
      {data?.executor && <div className="mt-4"><Muted>«Исполнитель» в новых договорах: <b>{data.executor}</b> · <span role="button" style={{ color: 'var(--accent)' }} onClick={() => go({ v: 'settings' })}>сменить</span></Muted></div>}
      {data?.appUrl && <div className="mt-5"><Btn kind="ghost" icon="external" onClick={() => openExternal(data.appUrl!)}>Открыть сайт</Btn></div>}
      <div className="mt-4"><Muted>Пришлите договор боту в чат — он найдёт его в реестре и подготовит записку.</Muted></div>
    </>
  );
}

// ───────── Поиск ─────────
function ContractRow({ c, onClick }: { c: Found; onClick: () => void }) {
  const debt = Number(c.debt) > 0;
  return (
    <Card onClick={onClick}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-[15px] leading-snug">№{shownNo(c.number)}{c.contractDate && <span className="font-normal" style={{ color: 'var(--muted)' }}> от {dateRu(c.contractDate)}</span>}</div>
          <div className="text-[14px] truncate">{c.supplier.name}</div>
          {c.goods && <Muted><span className="line-clamp-1">{c.goods}</span></Muted>}
        </div>
        <div className="text-right shrink-0">
          <div className="text-[14px] font-semibold" style={{ color: debt ? 'var(--debt)' : 'var(--paid)' }}>{debt ? num(c.debt) : 'оплачен'}</div>
          <Muted>{debt ? c.currency : `${num(c.amount)} ${c.currency}`}</Muted>
        </div>
      </div>
    </Card>
  );
}
function Search({ initial, go }: { initial: string; go: (v: View) => void }) {
  const [q, setQ] = useState(initial);
  const t = q.trim();
  const { data, loading, err } = useLoad<{ total: number; items: Found[] }>(t.length >= 2 ? `/tg/search?q=${encodeURIComponent(t)}` : null, 300);
  return (
    <>
      <Title sub="Можно как угодно: «Шариф стил», «Sharif Steel», в другой раскладке, номер, ИНН, товар">Поиск договора</Title>
      <SearchBox value={q} onChange={setQ} placeholder="Что найти?" autoFocus />
      {err && <ErrorBox text={err} />}
      {loading && <Spinner />}
      {!loading && data && (data.items.length ? <>
        <Muted>Найдено: {data.total}{data.total > data.items.length ? `, показаны ${data.items.length}` : ''} · сначала с долгом</Muted>
        <div className="space-y-2 mt-2">{data.items.map((c) => <ContractRow key={c.id} c={c} onClick={() => go({ v: 'contract', id: c.id })} />)}</div>
      </> : <Empty>По «{t}» ничего не нашлось</Empty>)}
      {t.length < 2 && <Empty>Напишите хотя бы 2 буквы или цифры</Empty>}
    </>
  );
}

// ───────── Договор: суммы, записка, срок оплаты, документы, папка Drive ─────────
interface ContractFull {
  id: string; number: string | null; contractDate: string | null; supplier: { id: string; name: string; taxId: string | null }; project: string | null; goods: string | null;
  currency: string; amount: string; paid: string; debt: string; executor: string | null; status: string;
  documents: { id: string; filename: string; driveUrl: string | null }[];
}
interface Suggest { options: { key: string; label: string; percent: string; amount: string; recommended: boolean }[]; reason: string; remaining: string; pending: string; terms: { percent: number; label: string | null }[] }
function Contract({ id, can, go }: { id: string; can: (p: string) => boolean; go: (v: View) => void }) {
  const { data: c, err } = useLoad<ContractFull>(`/contracts/${id}`);
  const sg = useLoad<Suggest>(can('payments.create') ? `/memos/suggest?contractId=${id}` : null);
  const folder = useLoad<{ url: string | null }>(c ? `/tg/folder?supplierId=${c.supplier.id}` : null);
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState(''), [custom, setCustom] = useState('');
  const [made, setMade] = useState<{ number: string; viewUrl: string; amount: string | null } | null>(null);

  const create = async (body: { option?: string; custom?: string }) => {
    setBusy(true); setMsg('');
    try {
      const r = await api<{ id: string; number: string; viewUrl: string }>('POST', '/memos', { contractId: id, ...body });
      const list = await api<{ items: { id: string; amount: string }[] }>('GET', `/memos?contractId=${id}&limit=5`).catch(() => ({ items: [] }));
      setMade({ number: r.number, viewUrl: r.viewUrl, amount: list.items.find((m) => m.id === r.id)?.amount ?? null });
      haptic('success'); sg.reload();
    } catch (e) {
      haptic('error');
      if (e instanceof ApiError && e.code === 'MEMO_PROFILE_REQUIRED') go({ v: 'settings', note: 'Для записки нужны ваши ФИО, рабочий телефон и номер, с которого продолжить записки. Заполните и вернитесь к договору.' });
      else setMsg(errText(e));
    } finally { setBusy(false); }
  };

  if (err) return <ErrorBox text={err} />;
  if (!c) return <Spinner />;
  const debt = Number(c.debt) > 0;
  return (
    <>
      <Title sub={c.contractDate ? `от ${dateRu(c.contractDate)}` : undefined}>№{shownNo(c.number)}</Title>
      <Card className="mb-3">
        <div className="font-semibold">{c.supplier.name}</div>
        {c.supplier.taxId && <Muted>ИНН {c.supplier.taxId}</Muted>}
        {c.goods && <div className="text-[14px] mt-1">{c.goods}</div>}
        <div className="grid grid-cols-3 gap-2 mt-3 text-center">
          <div><Muted>Сумма</Muted><div className="font-semibold text-[14px]">{num(c.amount)}</div></div>
          <div><Muted>Оплачено</Muted><div className="font-semibold text-[14px]" style={{ color: 'var(--paid)' }}>{num(c.paid)}</div></div>
          <div><Muted>Долг</Muted><div className="font-semibold text-[14px]" style={{ color: debt ? 'var(--debt)' : 'var(--paid)' }}>{num(c.debt)}</div></div>
        </div>
        <div className="text-center mt-1"><Muted>{c.currency}{c.project ? ` · заказ/проект: ${c.project}` : ''}{c.executor ? ` · исполнитель: ${c.executor}` : ''}</Muted></div>
      </Card>

      {made ? <MemoDone contractId={id} made={made} currency={c.currency} can={can} onAgain={() => setMade(null)} />
        : sg.data && can('payments.create') && <Card className="mb-3">
          <div className="font-semibold mb-1">📝 Служебная записка</div>
          <Muted>Остаток к оплате: {num(sg.data.remaining)} {c.currency}{Number(sg.data.pending) ? ` · уже в заявках: ${num(sg.data.pending)}` : ''}</Muted>
          {!!sg.data.terms.length && <Muted>График: {sg.data.terms.map((t) => `${t.percent} %${t.label ? ` ${t.label}` : ''}`).join(' → ')}</Muted>}
          {sg.data.reason && <div className="text-[13px] mt-1">💡 {sg.data.reason}</div>}
          <div className="space-y-2 mt-3">
            {sg.data.options.map((o) => <Btn key={o.key} kind={o.recommended ? 'primary' : 'soft'} disabled={busy} onClick={() => create({ option: o.key })}>{o.recommended ? '✅ ' : ''}{num(o.percent)} % — {num(o.amount)} {c.currency}</Btn>)}
            {sg.data.options.length > 0 && <div className="flex gap-2">
              <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Другое: 15% или 2 500 000" inputMode="decimal"
                className="flex-1 min-w-0 rounded-xl px-3 py-2.5 text-[15px] outline-none" style={{ background: 'var(--panel-2)', border: '1px solid var(--border)', color: 'var(--text)' }} />
              <button type="button" disabled={busy || !custom.trim()} onClick={() => create({ custom: custom.trim() })} className="rounded-xl px-4 font-semibold disabled:opacity-50" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>OK</button>
            </div>}
            {!sg.data.options.length && <Muted>Платить нечего — договор оплачен.</Muted>}
          </div>
          {msg && <div className="mt-2"><ErrorBox text={msg} /></div>}
        </Card>}

      <div className="space-y-2">
        {folder.data?.url && <Btn kind="soft" icon="folder" onClick={() => openExternal(folder.data!.url!)}>Папка поставщика в Google Drive</Btn>}
        {c.documents.length > 0 && <Card>
          <div className="font-semibold mb-1.5">Документы</div>
          {c.documents.map((d) => (
            <div key={d.id} className="flex items-center justify-between gap-2 py-1.5" style={{ borderTop: '1px solid var(--border)' }}>
              <span className="text-[14px] truncate">{d.filename}</span>
              {d.driveUrl ? <button type="button" className="text-[13px] font-semibold shrink-0" style={{ color: 'var(--accent)' }} onClick={() => openExternal(d.driveUrl!)}>Открыть</button> : <Muted>на сайте</Muted>}
            </div>
          ))}
        </Card>}
        <Btn kind="ghost" icon="search" onClick={() => go({ v: 'search', q: c.supplier.name })}>Все договоры поставщика</Btn>
      </div>
    </>
  );
}

function MemoDone({ contractId, made, currency, can, onAgain }: { contractId: string; made: { number: string; viewUrl: string; amount: string | null }; currency: string; can: (p: string) => boolean; onAgain: () => void }) {
  const weeks = useLoad<{ weeks: { year: number; month: number; week: number; label: string }[] }>(can('plans.manage') && made.amount ? '/tg/plan-weeks' : null);
  const [planned, setPlanned] = useState(''), [date, setDate] = useState(''), [err, setErr] = useState('');
  const plan = async (b: { week?: { year: number; month: number; week: number }; date?: string }) => {
    setErr('');
    try { const r = await api<{ label: string }>('POST', '/tg/plan', { contractId, amount: made.amount, note: `Служебная записка ${made.number}`, ...b }); setPlanned(r.label); haptic('success'); }
    catch (e) { setErr(errText(e)); haptic('error'); }
  };
  return (
    <Card className="mb-3">
      <div className="font-semibold text-[16px]">✅ Записка {made.number} готова</div>
      {made.amount && <Muted>{num(made.amount)} {currency} · заявка на оплату создана</Muted>}
      <div className="space-y-2 mt-3">
        <Btn icon="download" onClick={() => openExternal(made.viewUrl)}>Открыть и распечатать</Btn>
        {weeks.data && !planned && <>
          <div className="font-semibold mt-2">📅 Когда должна пройти оплата?</div>
          {weeks.data.weeks.map((w, i) => <Btn key={i} kind="soft" onClick={() => plan({ week: { year: w.year, month: w.month, week: w.week } })}>{['Эта неделя', 'Следующая неделя', 'Через неделю'][i]}: {w.label}</Btn>)}
          <div className="flex gap-2">
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="flex-1 min-w-0 rounded-xl px-3 py-2.5 text-[15px]" style={{ background: 'var(--panel-2)', border: '1px solid var(--border)', color: 'var(--text)' }} />
            <button type="button" disabled={!date} onClick={() => plan({ date })} className="rounded-xl px-4 font-semibold disabled:opacity-50" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>OK</button>
          </div>
        </>}
        {planned && <div className="text-[14px]">📅 Оплата запланирована: <b>{planned}</b> — в календаре платежей и в колонке недели Google Таблицы.</div>}
        {err && <ErrorBox text={err} />}
        <Btn kind="ghost" onClick={onAgain}>Ещё одна записка по этому договору</Btn>
      </div>
    </Card>
  );
}

// ───────── Долги ─────────
function Debt({ go }: { go: (v: View) => void }) {
  const [q, setQ] = useState('');
  const t = q.trim();
  const { data, loading, err } = useLoad<{ contracts: number; totals: { currency: string; amount: string }[]; suppliers: { id: string; name: string; contracts: number; totals: { currency: string; amount: string }[] }[] }>(`/tg/debt${t.length >= 2 ? `?q=${encodeURIComponent(t)}` : ''}`, t ? 300 : 0);
  return (
    <>
      <Title>Долги поставщикам</Title>
      <SearchBox value={q} onChange={setQ} placeholder="Поставщик (как угодно)" />
      {err && <ErrorBox text={err} />}
      {loading && !data && <Spinner />}
      {data && <>
        <Card className="mb-3"><Muted>{t ? `Долг по «${t}»` : 'Общий долг'} · договоров: {data.contracts}</Muted><div className="text-[19px] font-bold" style={{ color: 'var(--debt)' }}>{sum(data.totals)}</div></Card>
        {data.suppliers.length ? <div className="space-y-2">{data.suppliers.map((s) => (
          <Card key={s.id} onClick={() => go({ v: 'search', q: s.name })}>
            <div className="flex justify-between gap-2"><div className="font-semibold text-[14px] min-w-0">{s.name}</div><div className="text-[14px] font-semibold text-right shrink-0" style={{ color: 'var(--debt)' }}>{sum(s.totals)}</div></div>
            <Muted>договоров с долгом: {s.contracts}</Muted>
          </Card>
        ))}</div> : <Empty>Долгов нет</Empty>}
      </>}
    </>
  );
}

// ───────── План недели ─────────
function Week({ go }: { go: (v: View) => void }) {
  const [next, setNext] = useState(false);
  const { data, loading, err } = useLoad<{ label: string; count: number; totals: { currency: string; amount: string }[]; items: { contractId: string; number: string | null; supplier: string; amount: string; currency: string; note: string | null }[] }>(`/tg/week${next ? '?next=1' : ''}`);
  return (
    <>
      <Title>План платежей</Title>
      <div className="grid grid-cols-2 gap-2 mb-3 p-1 rounded-xl" style={{ background: 'var(--panel-2)' }}>
        {[false, true].map((n) => <button key={String(n)} type="button" onClick={() => setNext(n)} className="rounded-lg py-2 text-[14px] font-semibold" style={next === n ? { background: 'var(--panel)', boxShadow: 'var(--shadow-sm)' } : { color: 'var(--muted)' }}>{n ? 'Следующая неделя' : 'Эта неделя'}</button>)}
      </div>
      {err && <ErrorBox text={err} />}
      {loading && <Spinner />}
      {!loading && data && <>
        <Card className="mb-3"><Muted>📅 {data.label}</Muted><div className="text-[18px] font-bold" style={{ color: 'var(--plan)' }}>{data.count ? sum(data.totals) : 'платежей по плану нет'}</div>{data.count > 0 && <Muted>платежей: {data.count}</Muted>}</Card>
        <div className="space-y-2">{data.items.map((p, i) => (
          <Card key={i} onClick={() => go({ v: 'contract', id: p.contractId })}>
            <div className="flex justify-between gap-2"><div className="min-w-0"><div className="font-semibold text-[14px]">{p.supplier}</div><Muted>№{shownNo(p.number)}{p.note ? ` · ${p.note}` : ''}</Muted></div>
              <div className="font-semibold text-[14px] shrink-0">{num(p.amount)} {p.currency}</div></div>
          </Card>
        ))}</div>
      </>}
    </>
  );
}

// ───────── Мои записки ─────────
const REQ: Record<string, string> = { DRAFT: 'черновик', PENDING: 'на согласовании', APPROVED: 'согласована', REJECTED: 'отклонена', PAID: 'оплачена', CANCELLED: 'отменена' };
function MemoRow({ m }: { m: { id: string; number: string; memoDate: string; supplier: string; totals: { currency: string; amount: string }[]; url: string; status: string; requestStatus: string | null; contractNo?: string | null } }) {
  const icon = m.status === 'CANCELLED' ? '✖' : m.requestStatus === 'PAID' ? '✅' : '🕓';
  return (
    <Card onClick={() => openExternal(m.url)}>
      <div className="flex justify-between gap-2">
        <div className="min-w-0"><div className="font-semibold text-[14px]">{icon} {m.number} <span className="font-normal" style={{ color: 'var(--muted)' }}>от {dateRu(m.memoDate)}</span></div>
          <Muted>{m.supplier}{m.contractNo ? ` · №${shownNo(m.contractNo)}` : ''}</Muted>
          <Muted>{m.status === 'CANCELLED' ? 'отменена' : `заявка: ${REQ[m.requestStatus ?? ''] ?? '—'}`} · 🖨 открыть</Muted></div>
        <div className="font-semibold text-[14px] text-right shrink-0">{sum(m.totals)}</div>
      </div>
    </Card>
  );
}
function Memos({ go }: { go: (v: View) => void }) {
  const { data, loading, err } = useLoad<{ items: Parameters<typeof MemoRow>[0]['m'][] }>('/tg/memos');
  return (
    <>
      <Title sub="Нажмите — откроется печатная форма">Мои записки</Title>
      {err && <ErrorBox text={err} />}
      {loading && <Spinner />}
      {data && (data.items.length ? <div className="space-y-2">{data.items.map((m) => <MemoRow key={m.id} m={m} />)}</div>
        : <Empty>Записок пока нет. <span role="button" style={{ color: 'var(--accent)' }} onClick={() => go({ v: 'search' })}>Найдите договор</span> или пришлите его боту.</Empty>)}
    </>
  );
}

// ───────── Папки Google Drive ─────────
function Folders() {
  const [q, setQ] = useState('');
  const t = q.trim();
  const { data, loading, err } = useLoad<{ root: string | null; connected: boolean; items: { id: string; name: string; taxId: string | null; contracts: number; url: string }[] }>(`/tg/folders${t ? `?q=${encodeURIComponent(t)}` : ''}`, t ? 250 : 0);
  return (
    <>
      <Title sub="Procurement Finance — договоры / Поставщик · открываются в Google Drive">Папки поставщиков</Title>
      <SearchBox value={q} onChange={setQ} placeholder="Поставщик (как угодно)" />
      {err && <ErrorBox text={err} />}
      {loading && !data && <Spinner />}
      {data && !data.connected && <ErrorBox text="Google Drive не подключён — на сайте: «Google Sheets» → подключить Google." />}
      {data && <>
        {data.root && !t && <div className="mb-2"><Btn kind="soft" icon="folder" onClick={() => openExternal(data.root!)}>Вся папка «Procurement Finance — договоры»</Btn></div>}
        {data.items.length ? <div className="rounded-2xl overflow-hidden" style={{ background: 'var(--panel)', border: '1px solid var(--border)' }}>
          {data.items.map((f, i) => (
            <button key={f.id} type="button" onClick={() => { haptic(); openExternal(f.url); }} className="w-full flex items-center gap-3 px-3.5 py-3 text-left active:opacity-70" style={i ? { borderTop: '1px solid var(--border)' } : undefined}>
              <span style={{ color: 'var(--muted)' }}><Icon name="folder" size={22} /></span>
              <span className="flex-1 min-w-0"><span className="block text-[14px] truncate">{f.name}</span>{(f.taxId || f.contracts) ? <span className="block text-[12px]" style={{ color: 'var(--muted)' }}>{f.taxId ? `ИНН ${f.taxId} · ` : ''}договоров: {f.contracts}</span> : null}</span>
              <span style={{ color: 'var(--muted)' }}><Icon name="external" size={16} /></span>
            </button>
          ))}
        </div> : <Empty>{t ? `Папки по «${t}» нет` : 'Папок пока нет: они появляются, когда к договору прикрепляют файл.'}</Empty>}
      </>}
    </>
  );
}

// ───────── Настройки: «Исполнитель» и мои данные для записок ─────────
function Settings({ note, can }: { note?: string; can: (p: string) => boolean }) {
  const ex = useLoad<{ current: string | null; choices: string[] }>(can('payments.create') ? '/tg/executor' : null);
  const pr = useLoad<{ name: string | null; phone: string | null; nextNumber: string | null; complete: boolean; suggestName: string }>(can('payments.create') ? '/memos/profile' : null);
  const [own, setOwn] = useState(''), [ok, setOk] = useState(''), [err, setErr] = useState('');
  const [form, setForm] = useState<{ name: string; phone: string; start: string } | null>(null);
  useEffect(() => { if (pr.data && !form) setForm({ name: pr.data.name ?? pr.data.suggestName ?? '', phone: pr.data.phone ?? '', start: pr.data.nextNumber ?? '' }); }, [pr.data, form]);
  const setExec = async (name: string) => { setErr(''); try { await api('PUT', '/tg/executor', { name }); setOk(`«Исполнитель» в новых договорах — ${name}`); setOwn(''); ex.reload(); haptic('success'); } catch (e) { setErr(errText(e)); } };
  const saveProfile = async () => {
    if (!form) return; setErr('');
    try { await api('PUT', '/memos/profile', { name: form.name, phone: form.phone, ...(form.start ? { start: form.start } : {}) }); setOk('Мои данные сохранены'); pr.reload(); haptic('success'); }
    catch (e) { setErr(errText(e)); haptic('error'); }
  };
  const field = (k: 'name' | 'phone' | 'start', label: string, ph: string) => (
    <label className="block mb-2"><Muted>{label}</Muted>
      <input value={form?.[k] ?? ''} onChange={(e) => setForm((f) => (f ? { ...f, [k]: e.target.value } : f))} placeholder={ph}
        className="w-full rounded-xl px-3 py-2.5 text-[15px] outline-none mt-0.5" style={{ background: 'var(--panel-2)', border: '1px solid var(--border)', color: 'var(--text)' }} /></label>
  );
  const chips = useMemo(() => ex.data?.choices ?? [], [ex.data]);
  return (
    <>
      <Title>Настройки</Title>
      {note && <div className="mb-3"><ErrorBox text={note} /></div>}
      {ok && <div className="mb-3 rounded-xl p-3 text-[14px]" style={{ background: 'var(--t-green)' }}>✅ {ok}</div>}
      {err && <div className="mb-3"><ErrorBox text={err} /></div>}
      {ex.data && <Card className="mb-3">
        <div className="font-semibold">«Исполнитель» в новых договорах</div>
        <Muted>Бот ставит его сам, без вопроса. Сейчас: {ex.data.current ?? 'не выбран (бот спросит один раз)'}</Muted>
        <div className="flex flex-wrap gap-2 mt-2.5">{chips.map((n) => (
          <button key={n} type="button" onClick={() => setExec(n)} className="rounded-full px-3 py-1.5 text-[14px]"
            style={n === ex.data!.current ? { background: 'var(--accent)', color: 'var(--on-accent)' } : { background: 'var(--accent-soft)' }}>{n === ex.data!.current ? '✓ ' : ''}{n}</button>
        ))}</div>
        <div className="flex gap-2 mt-2.5">
          <input value={own} onChange={(e) => setOwn(e.target.value)} placeholder="Другое имя" className="flex-1 min-w-0 rounded-xl px-3 py-2.5 text-[15px] outline-none" style={{ background: 'var(--panel-2)', border: '1px solid var(--border)', color: 'var(--text)' }} />
          <button type="button" disabled={!own.trim()} onClick={() => setExec(own.trim())} className="rounded-xl px-4 font-semibold disabled:opacity-50" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>OK</button>
        </div>
      </Card>}
      {form && <Card>
        <div className="font-semibold mb-1">Мои данные для служебных записок</div>
        {field('name', 'ФИО («Ответственный»)', 'Адилов Юсуф')}
        {field('phone', 'Рабочий телефон', '+998 90 123 45 67')}
        {field('start', 'Номер следующей записки', 'CO-3081')}
        <Btn onClick={saveProfile}>Сохранить</Btn>
      </Card>}
    </>
  );
}
