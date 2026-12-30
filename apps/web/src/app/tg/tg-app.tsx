'use client';
import { textContains } from '@pf/shared';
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
type Session = { token: string; user: User & { csrfToken: string } };
interface AccessReq { id: string; status: 'PENDING' | 'REJECTED'; name: string; email: string; createdAt: string; rejectReason: string | null }
type View = { v: 'home' } | { v: 'search'; q?: string } | { v: 'contract'; id: string } | { v: 'debt' } | { v: 'week' } | { v: 'memos' } | { v: 'folders' } | { v: 'settings'; note?: string }
  | { v: 'approvals'; tab?: 'requests' | 'payments' } | { v: 'access' } | { v: 'fx' } | { v: 'changes' } | { v: 'users' } | { v: 'audit' } | { v: 'system' };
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
  const [onboard, setOnboard] = useState<{ initData: string; request: AccessReq | null } | null>(null);
  const [mustChange, setMustChange] = useState(false);
  const [stack, setStack] = useState<View[]>([{ v: 'home' }]);
  const view = stack[stack.length - 1]!;
  const go = useCallback((v: View) => { haptic(); setStack((s) => [...s, v]); window.scrollTo(0, 0); }, []);
  const back = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);
  const can = useCallback((p: string) => !!user?.permissions.includes(p), [user]);

  const enter = useCallback((r: Session) => {
    setBearer(r.token); setCsrf(r.user.csrfToken); setUser(r.user); setOnboard(null);
    setMustChange(r.user.mustChangePassword);
  }, []);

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
        enter(await api<Session>('POST', '/tg/auth', { initData }));
      } catch (e) {
        // Telegram не подключён: вход своей почтой и паролем или заявка на доступ
        if (e instanceof ApiError && e.code === 'NOT_LINKED') {
          const st = await fetch('/api/tg/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ initData }) }).then((r) => r.json()).catch(() => ({}));
          setOnboard({ initData, request: (st as { request?: AccessReq | null }).request ?? null });
        } else setFatal(errText(e));
      }
    };
    start();
  }, [enter]);

  // Кнопка «Назад» Telegram
  useEffect(() => {
    const t = tgApp();
    if (!t?.BackButton) return;
    if (stack.length > 1) { t.BackButton.show(); t.BackButton.onClick(back); } else t.BackButton.hide();
    return () => { try { t.BackButton.offClick(back); } catch { /* */ } };
  }, [stack.length, back]);

  if (fatal) return <Shell><div className="pt-16 text-center"><div className="text-4xl mb-3">🔒</div><div className="text-[15px]">{fatal}</div></div></Shell>;
  if (onboard) return <Shell><Onboarding initData={onboard.initData} request={onboard.request} onEnter={enter} /></Shell>;
  if (!user) return <Shell><Spinner /></Shell>;
  if (mustChange) return <Shell><ChangePassword onDone={() => { setMustChange(false); setUser({ ...user, mustChangePassword: false }); }} /></Shell>;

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
      {view.v === 'approvals' && <Approvals tab={view.tab ?? 'requests'} go={go} />}
      {view.v === 'access' && <AccessRequests />}
      {view.v === 'fx' && <Fx can={can} />}
      {view.v === 'changes' && <Changes go={go} />}
      {view.v === 'users' && <Users me={user.id} can={can} />}
      {view.v === 'audit' && <Audit />}
      {view.v === 'system' && <SystemStatus />}
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return <main className="min-h-screen px-3.5 pt-3 pb-10 max-w-xl mx-auto" style={{ background: 'var(--bg)', color: 'var(--text)' }}>{children}</main>;
}

// ───────── Главная ─────────
interface Inbox { requests: number | null; payments: number | null; fx: number | null; recon: number | null; changes: number | null; users: number | null; access: number | null }
interface HomeData {
  name: string; role: string; appUrl: string | null; executor: string | null; inbox: Inbox;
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
    { icon: 'user', label: 'Настройки', hint: 'исполнитель, мои данные, пароль', v: { v: 'settings' }, perm: '' },
  ];
  // Управление — по правам роли (администратор, финансы, суперадмин, настраиваемые роли)
  const adminAll: { icon: IconName; label: string; hint: string; v: View; perm: string }[] = [
    { icon: 'check', label: 'Согласование', hint: 'заявки и платежи', v: { v: 'approvals' }, perm: 'payments.approve' },
    { icon: 'fx', label: 'Курсы валют', hint: 'ЦБ, подтверждение', v: { v: 'fx' }, perm: 'fx.view' },
    { icon: 'sheet', label: 'Изменения в таблице', hint: 'что поменяли в Google Sheets', v: { v: 'changes' }, perm: 'sheets.changes' },
    { icon: 'key', label: 'Заявки на доступ', hint: 'новые сотрудники', v: { v: 'access' }, perm: 'users.manage' },
    { icon: 'users', label: 'Пользователи', hint: 'роли, доступ', v: { v: 'users' }, perm: 'users.view' },
    { icon: 'shield', label: 'Журнал', hint: 'кто что сделал', v: { v: 'audit' }, perm: 'audit.view' },
    { icon: 'system', label: 'Система', hint: 'копии, воркер, диск', v: { v: 'system' }, perm: 'settings.manage' },
  ];
  const admin = adminAll.filter((t) => can(t.perm));
  const ib = data?.inbox;
  const waitsAll: { label: string; n: number; v: View }[] = ib ? [
    { label: 'Новые сотрудники ждут доступа', n: ib.access ?? 0, v: { v: 'access' } },
    { label: 'Заявки на согласование', n: ib.requests ?? 0, v: { v: 'approvals', tab: 'requests' } },
    { label: 'Платежи на подтверждение', n: ib.payments ?? 0, v: { v: 'approvals', tab: 'payments' } },
    { label: 'Свежий курс ЦБ ждёт подтверждения', n: ib.fx ?? 0, v: { v: 'fx' } },
    { label: 'Изменения из Google Таблицы', n: ib.changes ?? 0, v: { v: 'changes' } },
  ] : [];
  const waits = waitsAll.filter((w) => w.n > 0);
  return (
    <>
      <div className="mb-4 mt-1"><div className="text-[22px] font-bold tracking-tight">Здравствуйте, {user.name}!</div>
        <Muted>Procurement Finance{data?.role && <> · <span className="rounded-full px-2 py-0.5 text-[12px] font-semibold" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>{data.role}</span></>}</Muted></div>
      {waits.length > 0 && <Card className="mb-3">
        <div className="font-semibold mb-1">🔔 Ждут вас</div>
        {waits.map((w) => (
          <button key={w.label} type="button" onClick={() => go(w.v)} className="w-full flex justify-between items-center py-2 text-left text-[14px]" style={{ borderTop: '1px solid var(--border)' }}>
            <span>{w.label}</span><span className="rounded-full px-2.5 py-0.5 font-bold text-[13px]" style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}>{w.n}</span>
          </button>
        ))}
      </Card>}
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
        {tiles.filter((t) => !t.perm || can(t.perm)).map((t) => (
          <Card key={t.label} onClick={() => go(t.v)}>
            <div className="h-9 w-9 rounded-xl grid place-items-center mb-2" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}><Icon name={t.icon} size={20} /></div>
            <div className="font-semibold text-[15px] leading-tight">{t.label}</div><Muted>{t.hint}</Muted>
          </Card>
        ))}
      </div>
      {admin.length > 0 && <>
        <div className="mt-5 mb-2 font-semibold">Управление</div>
        <div className="grid grid-cols-2 gap-2.5">
          {admin.map((t) => (
            <Card key={t.label} onClick={() => go(t.v)}>
              <div className="h-9 w-9 rounded-xl grid place-items-center mb-2" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}><Icon name={t.icon} size={20} /></div>
              <div className="font-semibold text-[15px] leading-tight">{t.label}</div><Muted>{t.hint}</Muted>
            </Card>
          ))}
        </div>
      </>}
      {!!ib?.recon && data?.appUrl && <div className="mt-3"><Muted>Сверка с банком: открытых задач {ib.recon} · <span role="button" style={{ color: 'var(--accent)' }} onClick={() => openExternal(data.appUrl!.replace(/\/dashboard$/, '/reconciliation'))}>открыть на сайте</span></Muted></div>}
      {!!data?.memos?.length && <>
        <div className="mt-5 mb-2 font-semibold">Последние записки</div>
        <div className="space-y-2">{data.memos.map((m) => <MemoRow key={m.id} m={m} />)}</div>
      </>}
      {data?.executor && <div className="mt-4"><Muted>«Исполнитель» в новых договорах: <b>{data.executor}</b> · <span role="button" style={{ color: 'var(--accent)' }} onClick={() => go({ v: 'settings' })}>сменить</span></Muted></div>}
      {data?.appUrl && <div className="mt-5"><Btn kind="ghost" icon="external" onClick={() => openExternal(data.appUrl!)}>Открыть сайт</Btn></div>}
      {can('payments.create') && <div className="mt-4"><Muted>Пришлите договор боту в чат — он найдёт его в реестре и подготовит записку.</Muted></div>}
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
  const me = useLoad<{ email: string; sitePasswordSet: boolean }>('/tg/me');
  const [pw, setPw] = useState({ a: '', b: '' });
  const setSitePw = async () => {
    setErr('');
    if (pw.a !== pw.b) { setErr('Пароли не совпадают'); return; }
    try { await api('POST', '/tg/site-password', { password: pw.a }); setOk(`Пароль для сайта задан. Вход на сайт: ${me.data?.email} и этот пароль.`); setPw({ a: '', b: '' }); me.reload(); haptic('success'); }
    catch (e) { setErr(errText(e)); haptic('error'); }
  };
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
      {me.data && <Card className="mb-3">
        <div className="font-semibold">Вход на сайт</div>
        <Muted>Почта (логин): <b>{me.data.email}</b></Muted>
        {me.data.sitePasswordSet ? <Muted>Пароль задан. Сменить — на сайте, в меню профиля.</Muted> : <div className="mt-2 space-y-2">
          <Muted>Задайте пароль для сайта (не короче 8 символов):</Muted>
          <input type="password" autoComplete="new-password" value={pw.a} onChange={(e) => setPw({ ...pw, a: e.target.value })} placeholder="Новый пароль" className="w-full rounded-xl px-3 py-2.5 text-[15px] outline-none" style={inputStyle} />
          <input type="password" autoComplete="new-password" value={pw.b} onChange={(e) => setPw({ ...pw, b: e.target.value })} placeholder="Ещё раз" className="w-full rounded-xl px-3 py-2.5 text-[15px] outline-none" style={inputStyle} />
          <Btn disabled={pw.a.length < 8} onClick={setSitePw}>Задать пароль</Btn>
        </div>}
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

// ───────── Управление: согласование заявок и платежей (финансы, суперадмин) ─────────
interface Req { id: string; contract: { id: string; number: string | null }; supplier: { name: string }; amount: string; currency: string; dueDate: string; comment: string | null; createdBy: { id: string; name: string | null } }
interface Pay { id: string; contract: { id: string; number: string | null }; supplier: { name: string }; paymentDate: string; amount: string; currency: string; kind: string; bankDocument: string | null; comment: string | null; createdBy: { id: string; name: string | null }; documentCount: number }
const inputStyle = { background: 'var(--panel-2)', border: '1px solid var(--border)', color: 'var(--text)' } as const;

/** Карточка с кнопками «Согласовать» / «Отклонить» (с причиной). Ошибка (например, переплата) — внутри карточки. */
function Decide({ children, onApprove, onReject, approveLabel = 'Согласовать' }: { children: ReactNode; onApprove: () => Promise<void>; onReject: (reason: string) => Promise<void>; approveLabel?: string }) {
  const [busy, setBusy] = useState(false), [rej, setRej] = useState<string | null>(null), [err, setErr] = useState(''), [done, setDone] = useState('');
  const run = async (f: () => Promise<void>, ok: string) => { setBusy(true); setErr(''); try { await f(); setDone(ok); haptic('success'); } catch (e) { setErr(errText(e)); haptic('error'); } finally { setBusy(false); } };
  return (
    <Card>
      {children}
      {done ? <div className="mt-2 text-[14px] font-semibold">{done}</div> : <>
        {rej === null ? <div className="grid grid-cols-2 gap-2 mt-2.5">
          <Btn disabled={busy} onClick={() => run(onApprove, '✅ Готово')}>{approveLabel}</Btn>
          <Btn kind="ghost" disabled={busy} onClick={() => setRej('')}>Отклонить</Btn>
        </div> : <div className="mt-2.5 space-y-2">
          <input autoFocus value={rej} onChange={(e) => setRej(e.target.value)} placeholder="Причина отклонения" className="w-full rounded-xl px-3 py-2.5 text-[15px] outline-none" style={inputStyle} />
          <div className="grid grid-cols-2 gap-2">
            <Btn disabled={busy || rej.trim().length < 3} onClick={() => run(() => onReject(rej.trim()), '✖ Отклонено')}>Отклонить</Btn>
            <Btn kind="ghost" onClick={() => setRej(null)}>Отмена</Btn>
          </div>
        </div>}
        {err && <div className="mt-2"><ErrorBox text={err} /></div>}
      </>}
    </Card>
  );
}

function Approvals({ tab: initial, go }: { tab: 'requests' | 'payments'; go: (v: View) => void }) {
  const [tab, setTab] = useState(initial);
  const reqs = useLoad<{ items: Req[] }>(tab === 'requests' ? '/payment-requests?status=REQUESTED&limit=100' : null);
  const pays = useLoad<{ items: Pay[]; total: number }>(tab === 'payments' ? '/payments?status=PENDING&pageSize=100' : null);
  const cur = tab === 'requests' ? reqs : pays;
  const approvePay = async (p: Pay) => {
    try { await api('POST', `/payments/${p.id}/approve`, {}); }
    catch (e) {
      if (e instanceof ApiError && e.code === 'OVERPAYMENT' && confirm(`${e.message}\n\nПодтвердить с переплатой?`)) { await api('POST', `/payments/${p.id}/approve`, { confirmOverpayment: true }); return; }
      throw e;
    }
  };
  return (
    <>
      <Title sub="Свои заявки и платежи согласует другой сотрудник">Согласование</Title>
      <div className="grid grid-cols-2 gap-2 mb-3 p-1 rounded-xl" style={{ background: 'var(--panel-2)' }}>
        {(['requests', 'payments'] as const).map((t) => <button key={t} type="button" onClick={() => setTab(t)} className="rounded-lg py-2 text-[14px] font-semibold" style={tab === t ? { background: 'var(--panel)', boxShadow: 'var(--shadow-sm)' } : { color: 'var(--muted)' }}>{t === 'requests' ? 'Заявки на оплату' : 'Платежи'}</button>)}
      </div>
      {cur.err && <ErrorBox text={cur.err} />}
      {cur.loading && <Spinner />}
      {tab === 'requests' && reqs.data && !reqs.loading && (reqs.data.items.length ? <div className="space-y-2">{reqs.data.items.map((r) => (
        <Decide key={r.id} onApprove={() => api('POST', `/payment-requests/${r.id}/approve`)} onReject={(reason) => api('POST', `/payment-requests/${r.id}/reject`, { reason })}>
          <div className="flex justify-between gap-2" role="button" onClick={() => go({ v: 'contract', id: r.contract.id })}>
            <div className="min-w-0"><div className="font-semibold text-[14px]">{r.supplier.name}</div><Muted>№{shownNo(r.contract.number)} · оплатить до {dateRu(r.dueDate)}</Muted><Muted>от: {r.createdBy.name ?? '—'}{r.comment ? ` · ${r.comment}` : ''}</Muted></div>
            <div className="font-bold text-[15px] shrink-0 text-right">{num(r.amount)}<Muted>{r.currency}</Muted></div>
          </div>
        </Decide>
      ))}</div> : <Empty>Заявок на согласование нет 👍</Empty>)}
      {tab === 'payments' && pays.data && !pays.loading && (pays.data.items.length ? <div className="space-y-2">{pays.data.items.map((p) => (
        <Decide key={p.id} approveLabel="Подтвердить" onApprove={() => approvePay(p)} onReject={(reason) => api('POST', `/payments/${p.id}/reject`, { reason })}>
          <div className="flex justify-between gap-2" role="button" onClick={() => go({ v: 'contract', id: p.contract.id })}>
            <div className="min-w-0"><div className="font-semibold text-[14px]">{p.kind === 'REFUND' ? '↩ Возврат · ' : ''}{p.supplier.name}</div><Muted>№{shownNo(p.contract.number)} · платёж от {dateRu(p.paymentDate)}</Muted>
              <Muted>от: {p.createdBy.name ?? '—'}{p.bankDocument ? ` · п/п ${p.bankDocument}` : ''}{p.documentCount ? ` · 📎 ${p.documentCount}` : ''}</Muted></div>
            <div className="font-bold text-[15px] shrink-0 text-right">{num(p.amount)}<Muted>{p.currency}</Muted></div>
          </div>
        </Decide>
      ))}</div> : <Empty>Платежей на подтверждение нет 👍</Empty>)}
    </>
  );
}

// ───────── Курсы валют ─────────
interface Rate { id: string; currency: string; uzsPerUnit: string; effectiveDate: string | null; status: string; source: string }
function Fx({ can }: { can: (p: string) => boolean }) {
  const { data, err, loading, reload } = useLoad<Rate[]>('/fx/rates');
  const [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const act = async (f: () => Promise<unknown>, ok: string) => { setBusy(true); setMsg(''); try { await f(); setMsg(ok); haptic('success'); reload(); } catch (e) { setMsg(`⚠ ${errText(e)}`); haptic('error'); } finally { setBusy(false); } };
  const latest = useMemo(() => {
    const m = new Map<string, Rate>();
    const today = new Date().toISOString().slice(0, 10);
    for (const r of data ?? []) if (r.status === 'CONFIRMED' && (r.effectiveDate ?? '').slice(0, 10) <= today) { const x = m.get(r.currency); if (!x || (r.effectiveDate ?? '') > (x.effectiveDate ?? '')) m.set(r.currency, r); }
    return [...m.values()];
  }, [data]);
  // Только самый свежий курс ЦБ по каждой валюте — прошлые дни не показываются
  const pending = useMemo(() => {
    const m = new Map<string, Rate>();
    for (const r of data ?? []) if (r.status === 'PENDING_CONFIRMATION') { const x = m.get(r.currency); if (!x || (r.effectiveDate ?? '') > (x.effectiveDate ?? '')) m.set(r.currency, r); }
    return [...m.values()];
  }, [data]);
  return (
    <>
      <Title sub="UZS за 1 единицу валюты">Курсы валют</Title>
      {err && <ErrorBox text={err} />}
      {loading && !data && <Spinner />}
      {data && <>
        <Card className="mb-3">
          <div className="font-semibold mb-1">Действующие</div>
          {latest.length ? latest.map((r) => (
            <div key={r.id} className="flex justify-between py-1.5 text-[15px]" style={{ borderTop: '1px solid var(--border)' }}>
              <span className="font-semibold">{r.currency}</span><span>{num(r.uzsPerUnit)} <Muted>с {dateRu(r.effectiveDate?.slice(0, 10))}</Muted></span>
            </div>
          )) : <Muted>Подтверждённых курсов нет — итоги в USD неполные</Muted>}
        </Card>
        {can('fx.manage') && <>
          {pending.length > 0 && <Card className="mb-3">
            <div className="font-semibold mb-1">Ждут подтверждения</div>
            {pending.map((r) => (
              <div key={r.id} className="py-2" style={{ borderTop: '1px solid var(--border)' }}>
                <div className="flex justify-between text-[15px]"><span className="font-semibold">{r.currency}</span><span>{num(r.uzsPerUnit)} <Muted>{r.effectiveDate ? `на ${dateRu(r.effectiveDate.slice(0, 10))}` : ''}{r.source.startsWith('CBU') ? ' · ЦБ' : ''}</Muted></span></div>
                <div className="grid grid-cols-2 gap-2 mt-1.5">
                  <Btn disabled={busy} onClick={() => act(() => api('POST', `/fx/rates/${r.id}/confirm`, {}), `✅ Курс ${r.currency} подтверждён`)}>Подтвердить</Btn>
                  <Btn kind="ghost" disabled={busy} onClick={() => act(() => api('POST', `/fx/rates/${r.id}/reject`), `Курс ${r.currency} отклонён`)}>Отклонить</Btn>
                </div>
              </div>
            ))}
          </Card>}
          <Btn kind="soft" disabled={busy} icon="download" onClick={() => act(() => api('POST', '/fx/fetch-cbu'), 'Курсы ЦБ получены — подтвердите их выше')}>Получить курсы ЦБ</Btn>
        </>}
        {msg && <div className="mt-2 text-[14px]">{msg}</div>}
      </>}
    </>
  );
}

// ───────── Изменения из Google Таблицы ─────────
interface Change { id: string; at: string; kind: string; field: string | null; fromValue: string | null; toValue: string | null; supplierName: string | null; contractNo: string | null; contractId: string | null; rowNumber: number | null; note: string | null; seenAt: string | null }
const KIND: Record<string, string> = { FIELD: 'изменено', PLAN: 'план', PAID: 'оплата', ROW_ADDED: 'новая строка', ROW_REMOVED: 'строка удалена' };
function Changes({ go }: { go: (v: View) => void }) {
  const { data, err, loading, reload } = useLoad<{ items: Change[]; unseen: number }>('/sheet-sync/changes?unseen=1&limit=100');
  const [busy, setBusy] = useState(false);
  const seenAll = async () => { setBusy(true); try { await api('POST', '/sheet-sync/changes/seen', { all: true }); haptic('success'); reload(); } finally { setBusy(false); } };
  return (
    <>
      <Title sub="Что поменяли прямо в Google Таблице, не через приложение">Изменения в таблице</Title>
      {err && <ErrorBox text={err} />}
      {loading && !data && <Spinner />}
      {data && (data.items.length ? <>
        <div className="space-y-2 mb-3">{data.items.map((c) => (
          <Card key={c.id} onClick={c.contractId ? () => go({ v: 'contract', id: c.contractId! }) : undefined}>
            <div className="text-[14px] font-semibold">{c.supplierName ?? '—'}{c.contractNo ? <span className="font-normal" style={{ color: 'var(--muted)' }}> · №{shownNo(c.contractNo)}</span> : null}</div>
            <div className="text-[14px] mt-0.5">{KIND[c.kind] ?? c.kind}{c.field ? `: ${c.field}` : ''}{(c.fromValue || c.toValue) ? <> — <s style={{ color: 'var(--muted)' }}>{c.fromValue || 'пусто'}</s> → <b>{c.toValue || 'пусто'}</b></> : null}</div>
            <Muted>{new Date(c.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}{c.rowNumber ? ` · строка ${c.rowNumber}` : ''}{c.note ? ` · ${c.note}` : ''}</Muted>
          </Card>
        ))}</div>
        <Btn kind="soft" icon="check" disabled={busy} onClick={seenAll}>Отметить все просмотренными ({data.unseen})</Btn>
      </> : <Empty>Новых изменений нет 👍</Empty>)}
    </>
  );
}

// ───────── Пользователи ─────────
interface U { id: string; email: string; name: string; role: string; customRole: { name: string } | null; isActive: boolean; lockedUntil: string | null }
const ROLE: Record<string, string> = { SUPER_ADMIN: 'Суперадмин', ADMIN: 'Администратор', FINANCE: 'Финансы', MANAGER: 'Менеджер', VIEWER: 'Просмотр' };
function Users({ me, can }: { me: string; can: (p: string) => boolean }) {
  const { data, err, loading, reload } = useLoad<U[]>('/users');
  const [q, setQ] = useState(''), [msg, setMsg] = useState('');
  const toggle = async (u: U) => {
    if (!confirm(u.isActive ? `Отключить ${u.name}? Все его сеансы завершатся.` : `Включить ${u.name}?`)) return;
    setMsg('');
    try { await api('PATCH', `/users/${u.id}`, { isActive: !u.isActive }); haptic('success'); reload(); } catch (e) { setMsg(errText(e)); haptic('error'); }
  };
  const t = q.trim().toLowerCase();
  const list = (data ?? []).filter((u) => !t || textContains(t, u.name, u.email));
  return (
    <>
      <Title sub={data ? `всего: ${data.length} · активных: ${data.filter((u) => u.isActive).length}` : undefined}>Пользователи</Title>
      <SearchBox value={q} onChange={setQ} placeholder="Имя или почта" />
      {(err || msg) && <div className="mb-2"><ErrorBox text={err || msg} /></div>}
      {loading && !data && <Spinner />}
      <div className="space-y-2">{list.map((u) => (
        <Card key={u.id}>
          <div className="flex justify-between items-center gap-2">
            <div className="min-w-0" style={{ opacity: u.isActive ? 1 : 0.55 }}>
              <div className="font-semibold text-[14px]">{u.name}{u.id === me ? ' (вы)' : ''}</div>
              <Muted>{u.email}</Muted>
              <Muted>{u.customRole?.name ?? ROLE[u.role] ?? u.role}{!u.isActive ? ' · отключён' : u.lockedUntil && new Date(u.lockedUntil) > new Date() ? ' · 🔒 заблокирован' : ''}</Muted>
            </div>
            {can('users.manage') && u.id !== me && <button type="button" onClick={() => toggle(u)} className="shrink-0 rounded-xl px-3 py-2 text-[13px] font-semibold"
              style={u.isActive ? { border: '1px solid var(--border)', color: 'var(--debt)' } : { background: 'var(--accent)', color: 'var(--on-accent)' }}>{u.isActive ? 'Отключить' : 'Включить'}</button>}
          </div>
        </Card>
      ))}</div>
      {can('users.manage') && <div className="mt-3"><Muted>Создать пользователя, сменить роль или пароль — на сайте, раздел «Пользователи».</Muted></div>}
    </>
  );
}

// ───────── Журнал аудита ─────────
interface Log { id: string; at: string; userEmail: string | null; action: string; entity: string }
const ACTION: Record<string, string> = {
  'auth.login': 'вход', 'auth.logout': 'выход', 'auth.login_failed': 'неудачный вход', 'payment.create': 'платёж создан', 'payment.approve': 'платёж подтверждён', 'payment.reject': 'платёж отклонён',
  'request.create': 'заявка создана', 'request.approve': 'заявка согласована', 'request.reject': 'заявка отклонена', 'contract.create': 'договор создан', 'contract.update': 'договор изменён',
  'fx.confirm': 'курс подтверждён', 'fx.create': 'курс введён', 'user.update': 'пользователь изменён', 'user.create': 'пользователь создан', 'user.delete': 'пользователь удалён', 'memo.create': 'записка создана',
};
function Audit() {
  const [items, setItems] = useState<Log[]>([]), [next, setNext] = useState<string | null>(null), [err, setErr] = useState(''), [loading, setLoading] = useState(true);
  const load = useCallback(async (cursor?: string) => {
    setLoading(true);
    try { const r = await api<{ items: Log[]; next: string | null }>('GET', `/audit?take=50${cursor ? `&cursor=${cursor}` : ''}`); setItems((x) => (cursor ? [...x, ...r.items] : r.items)); setNext(r.next); }
    catch (e) { setErr(errText(e)); } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <>
      <Title sub="Последние действия в системе">Журнал</Title>
      {err && <ErrorBox text={err} />}
      <div className="rounded-2xl overflow-hidden" style={{ background: 'var(--panel)', border: '1px solid var(--border)' }}>
        {items.map((l, i) => (
          <div key={l.id} className="px-3.5 py-2.5" style={i ? { borderTop: '1px solid var(--border)' } : undefined}>
            <div className="text-[14px]">{ACTION[l.action] ?? l.action}</div>
            <Muted>{new Date(l.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · {l.userEmail ?? 'система'}</Muted>
          </div>
        ))}
      </div>
      {loading && <Spinner />}
      {next && !loading && <div className="mt-3"><Btn kind="ghost" onClick={() => load(next)}>Показать ещё</Btn></div>}
    </>
  );
}

// ───────── Состояние системы ─────────
interface Status { status: 'ok' | 'warn' | 'error'; checks: { id: string; title: string; status: 'ok' | 'warn' | 'error'; detail: string }[]; counters: { activeUsers: number; activeSessions: number; pendingPayments: number; openReconciliations: number; dbSize: string | null } }
const LVL = { ok: '🟢', warn: '🟡', error: '🔴' } as const;
function SystemStatus() {
  const { data, err, loading, reload } = useLoad<Status>('/system/status');
  return (
    <>
      <Title sub={data ? `${LVL[data.status]} ${data.status === 'ok' ? 'всё в порядке' : data.status === 'warn' ? 'есть предупреждения' : 'есть ошибки'}` : undefined}>Система</Title>
      {err && <ErrorBox text={err} />}
      {loading && !data && <Spinner />}
      {data && <>
        <div className="grid grid-cols-2 gap-2 mb-3">
          {[['Пользователей', data.counters.activeUsers], ['Сеансов', data.counters.activeSessions], ['Платежей ждут', data.counters.pendingPayments], ['База', data.counters.dbSize ?? '—']].map(([k, v]) => (
            <Card key={String(k)}><Muted>{k}</Muted><div className="font-bold text-[17px]">{v}</div></Card>
          ))}
        </div>
        <div className="space-y-2">{[...data.checks].sort((a, b) => ['error', 'warn', 'ok'].indexOf(a.status) - ['error', 'warn', 'ok'].indexOf(b.status)).map((c) => (
          <Card key={c.id}><div className="text-[14px] font-semibold">{LVL[c.status]} {c.title}</div><Muted>{c.detail}</Muted></Card>
        ))}</div>
        <div className="mt-3"><Btn kind="ghost" onClick={reload}>Обновить</Btn></div>
      </>}
    </>
  );
}

// ───────── Вход или регистрация (Telegram ещё не подключён) ─────────
const field = (value: string, set: (v: string) => void, ph: string, type = 'text', auto?: string) => (
  <input value={value} onChange={(e) => set(e.target.value)} placeholder={ph} type={type} autoComplete={auto}
    className="w-full rounded-xl px-3 py-3 text-[16px] outline-none" style={inputStyle} />
);
function Onboarding({ initData, request, onEnter }: { initData: string; request: AccessReq | null; onEnter: (s: Session) => void }) {
  const [tab, setTab] = useState<'login' | 'register'>(request ? 'register' : 'login');
  const [req, setReq] = useState(request);
  const [email, setEmail] = useState(''), [pass, setPass] = useState('');
  const [f, setF] = useState({ name: '', email: '', phone: '', note: '' });
  const [busy, setBusy] = useState(false), [err, setErr] = useState(''), [edit, setEdit] = useState(false);
  const login = async () => {
    setBusy(true); setErr('');
    try { onEnter(await api<Session>('POST', '/tg/link', { initData, email, password: pass })); haptic('success'); }
    catch (e) { setErr(errText(e)); haptic('error'); } finally { setBusy(false); }
  };
  const register = async () => {
    setBusy(true); setErr('');
    try { const r = await api<{ request: AccessReq }>('POST', '/tg/register', { initData, ...f }); setReq(r.request); setEdit(false); haptic('success'); }
    catch (e) { setErr(errText(e)); haptic('error'); } finally { setBusy(false); }
  };
  return (
    <>
      <div className="pt-4 mb-4 text-center"><div className="text-4xl mb-2">👋</div><div className="text-[21px] font-bold">Procurement Finance</div><Muted>Подключите Telegram, чтобы пользоваться приложением</Muted></div>
      <div className="grid grid-cols-2 gap-2 mb-3 p-1 rounded-xl" style={{ background: 'var(--panel-2)' }}>
        {(['login', 'register'] as const).map((t) => <button key={t} type="button" onClick={() => { setTab(t); setErr(''); }} className="rounded-lg py-2 text-[14px] font-semibold" style={tab === t ? { background: 'var(--panel)', boxShadow: 'var(--shadow-sm)' } : { color: 'var(--muted)' }}>{t === 'login' ? 'У меня есть доступ' : 'Я новый сотрудник'}</button>)}
      </div>
      {tab === 'login' && <Card>
        <Muted>Войдите почтой и паролем от сайта — Telegram подключится сам, больше вводить ничего не придётся.</Muted>
        <div className="space-y-2 mt-3">
          {field(email, setEmail, 'Рабочая почта', 'email', 'username')}
          {field(pass, setPass, 'Пароль от сайта', 'password', 'current-password')}
          <Btn disabled={busy || !email.trim() || !pass} onClick={login}>Войти и подключить Telegram</Btn>
        </div>
      </Card>}
      {tab === 'register' && (req?.status === 'PENDING' && !edit ? <Card>
        <div className="text-[16px] font-semibold">🕓 Заявка отправлена</div>
        <div className="text-[14px] mt-1">{req.name} · {req.email}</div>
        <Muted>Администратор получил её в Telegram. Когда он откроет доступ, бот пришлёт сообщение — откройте приложение снова.</Muted>
        <div className="mt-3"><Btn kind="ghost" onClick={() => { setF({ name: req.name, email: req.email, phone: '', note: '' }); setEdit(true); }}>Исправить заявку</Btn></div>
      </Card> : <Card>
        {req?.status === 'REJECTED' && <div className="mb-2"><ErrorBox text={`Прошлая заявка отклонена${req.rejectReason ? `: ${req.rejectReason}` : ''}. Можно подать новую.`} /></div>}
        <Muted>Заполните — администратор одобрит заявку и выберет вашу роль.</Muted>
        <div className="space-y-2 mt-3">
          {field(f.name, (v) => setF({ ...f, name: v }), 'Фамилия Имя Отчество', 'text', 'name')}
          {field(f.email, (v) => setF({ ...f, email: v }), 'Рабочая почта (будет логином сайта)', 'email', 'email')}
          {field(f.phone, (v) => setF({ ...f, phone: v }), 'Рабочий телефон', 'tel', 'tel')}
          {field(f.note, (v) => setF({ ...f, note: v }), 'Отдел / должность')}
          <Btn disabled={busy || f.name.trim().length < 5 || !f.email.includes('@')} onClick={register}>Отправить заявку</Btn>
        </div>
      </Card>)}
      {err && <div className="mt-3"><ErrorBox text={err} /></div>}
    </>
  );
}

/** Пароль, выданный администратором (или слабый), нужно сменить — прямо здесь, без сайта. */
function ChangePassword({ onDone }: { onDone: () => void }) {
  const [cur, setCur] = useState(''), [a, setA] = useState(''), [b, setB] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const save = async () => {
    setErr('');
    if (a !== b) { setErr('Новые пароли не совпадают'); return; }
    setBusy(true);
    try { await api('POST', '/auth/change-password', { current: cur, next: a }); haptic('success'); onDone(); }
    catch (e) { setErr(errText(e)); haptic('error'); } finally { setBusy(false); }
  };
  return (
    <>
      <Title sub="Временный пароль от администратора нужно заменить своим — один раз">Смените пароль</Title>
      <Card><div className="space-y-2">
        {field(cur, setCur, 'Текущий (временный) пароль', 'password', 'current-password')}
        {field(a, setA, 'Новый пароль, не короче 8 символов', 'password', 'new-password')}
        {field(b, setB, 'Новый пароль ещё раз', 'password', 'new-password')}
        <Btn disabled={busy || !cur || a.length < 8} onClick={save}>Сохранить</Btn>
      </div></Card>
      {err && <div className="mt-3"><ErrorBox text={err} /></div>}
    </>
  );
}

// ───────── Заявки на доступ (администратор) ─────────
function AccessRequests() {
  const { data, err, loading, reload } = useLoad<{ roles: { key: string; label: string }[]; items: { id: string; name: string; email: string; phone: string | null; note: string | null; username: string | null; createdAt: string }[] }>('/tg/access-requests');
  const [role, setRole] = useState<Record<string, string>>({});
  return (
    <>
      <Title sub="Сотрудник подал заявку из Telegram — выберите роль и откройте доступ">Заявки на доступ</Title>
      {err && <ErrorBox text={err} />}
      {loading && !data && <Spinner />}
      {data && (data.items.length ? <div className="space-y-2">{data.items.map((r) => (
        <Decide key={r.id} approveLabel="Открыть доступ"
          onApprove={async () => { if (!role[r.id]) throw new Error('Выберите роль'); await api('POST', `/tg/access-requests/${r.id}/approve`, { role: role[r.id] }); setTimeout(reload, 1200); }}
          onReject={async (reason) => { await api('POST', `/tg/access-requests/${r.id}/reject`, { reason }); setTimeout(reload, 1200); }}>
          <div className="font-semibold text-[15px]">{r.name}</div>
          <Muted>✉ {r.email}{r.phone ? ` · 📞 ${r.phone}` : ''}</Muted>
          {(r.note || r.username) && <Muted>{r.note ?? ''}{r.note && r.username ? ' · ' : ''}{r.username ? `@${r.username}` : ''}</Muted>}
          <Muted>подана {new Date(r.createdAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</Muted>
          <div className="flex flex-wrap gap-1.5 mt-2">{data.roles.map((c) => (
            <button key={c.key} type="button" onClick={() => { haptic(); setRole({ ...role, [r.id]: c.key }); }} className="rounded-full px-3 py-1.5 text-[13px]"
              style={role[r.id] === c.key ? { background: 'var(--accent)', color: 'var(--on-accent)' } : { background: 'var(--accent-soft)' }}>{role[r.id] === c.key ? '✓ ' : ''}{c.label}</button>
          ))}</div>
        </Decide>
      ))}</div> : <Empty>Новых заявок нет 👍</Empty>)}
    </>
  );
}
