'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ROLE_LABELS, type Permission } from '@pf/shared';
import { Icon, type IconName } from '@/lib/icons';
import { useSession } from '@/lib/session';
import { labelTables } from '@/lib/table-cards';
import { GlobalSearch } from '@/lib/global-search';
import { Logo } from '@/lib/logo';
import { useSheetSummary } from '@/lib/sheet-changes';
import { useDataQualitySummary } from '@/lib/data-quality';
import { InstallButton } from '@/lib/install';

// Только реально работающие разделы, сгруппированные по смыслу (порядок групп — порядок в меню).
const GROUPS = ['Главное', 'Учёт', 'Оплата', 'Контроль', 'Данные', 'Администрирование'] as const;
type Group = (typeof GROUPS)[number];
const NAV: { href: string; label: string; perm: Permission; icon: IconName; group: Group }[] = [
  { href: '/dashboard', label: 'Dashboard', perm: 'dashboard.view', icon: 'dashboard', group: 'Главное' },
  { href: '/suppliers', label: 'Контрагенты', perm: 'suppliers.view', icon: 'suppliers', group: 'Учёт' },
  { href: '/contracts', label: 'Договоры', perm: 'contracts.view', icon: 'contracts', group: 'Учёт' },
  { href: '/payments', label: 'Платежи', perm: 'payments.view', icon: 'payments', group: 'Учёт' },
  { href: '/payment-requests', label: 'Заявки на оплату', perm: 'payments.view', icon: 'request', group: 'Оплата' },
  { href: '/memos', label: 'Служебные записки', perm: 'payments.view', icon: 'memo', group: 'Оплата' },
  { href: '/calendar', label: 'Календарь платежей', perm: 'plans.view', icon: 'calendar', group: 'Оплата' },
  { href: '/reconciliation', label: 'Сверка', perm: 'reconciliation.view', icon: 'check', group: 'Контроль' },
  { href: '/bank', label: 'Сверка с банком', perm: 'reconciliation.view', icon: 'bank', group: 'Контроль' },
  { href: '/reports', label: 'Отчёты', perm: 'reports.view', icon: 'reports', group: 'Контроль' },
  { href: '/data-quality', label: 'Качество данных', perm: 'import.view', icon: 'check', group: 'Контроль' },
  { href: '/imports', label: 'Импорт', perm: 'import.view', icon: 'import', group: 'Данные' },
  { href: '/google', label: 'Google Sheets', perm: 'import.view', icon: 'sheet', group: 'Данные' },
  { href: '/sheet-changes', label: 'Изменения из Google', perm: 'sheets.changes', icon: 'sheet', group: 'Данные' },
  { href: '/fx', label: 'Курсы валют', perm: 'fx.view', icon: 'fx', group: 'Данные' },
  { href: '/users', label: 'Пользователи', perm: 'users.view', icon: 'users', group: 'Администрирование' },
  { href: '/roles', label: 'Роли и права', perm: 'roles.manage', icon: 'shield', group: 'Администрирование' },
  { href: '/notifications', label: 'Уведомления', perm: 'settings.manage', icon: 'bell', group: 'Администрирование' },
  { href: '/system', label: 'Система', perm: 'settings.manage', icon: 'system', group: 'Администрирование' },
];

const TAB_LEFT = ['/dashboard', '/contracts'], TAB_RIGHT = ['/payments'];
/** Быстрое создание (кнопка «+» на телефоне): только то, на что у пользователя есть право. */
const CREATE: { href: string; label: string; hint: string; perm: Permission; icon: IconName }[] = [
  { href: '/payments/new', label: 'Платёж', hint: 'Зарегистрировать оплату поставщику', perm: 'payments.create', icon: 'payments' },
  { href: '/contracts/new', label: 'Договор', hint: 'Новый договор с поставщиком', perm: 'contracts.manage', icon: 'contracts' },
  { href: '/calendar', label: 'План платежа', hint: 'Запланировать оплату на неделю', perm: 'plans.manage', icon: 'calendar' },
  { href: '/fx', label: 'Курс валюты', hint: 'Ввести или подтвердить курс', perm: 'fx.manage', icon: 'fx' },
];
const TAB_LABEL: Record<string, string> = { '/calendar': 'Календарь' };
const initials = (name: string) => name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((s) => s[0]!.toUpperCase()).join('') || '?';

function Brand() {
  return (
    <Link href="/dashboard" className="flex items-center gap-2.5 px-1 py-1 whitespace-nowrap" style={{ color: 'var(--text)', textDecoration: 'none' }}>
      {/* знак «живёт»: время от времени руки поворачиваются (симметрия — поворот на 180° бесшовный) */}
      <span className="pf-logo-idle"><Logo slot size="clamp(32px, 2.4vw, 46px)" variant="intro" /></span>
      <span className="leading-tight nl-label"><span className="block font-semibold tracking-tight">Procurement</span><span className="block text-xs muted -mt-0.5">Finance</span></span>
    </Link>
  );
}

export default function AppLayout({ children }: { children: ReactNode }) {
  const { me, loading, can, logout } = useSession();
  const path = usePathname();
  const [dark, setDark] = useState(false);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [creating, setCreating] = useState(false);
  const sheet = useSheetSummary();
  const dq = useDataQualitySummary();   // значок «строки реестра не загружены»   // значок «новых изменений из таблицы» (только у тех, у кого есть право)
  const closeRef = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const [themeReady, setThemeReady] = useState(false);
  useEffect(() => { try { setDark(localStorage.getItem('pf-theme') === 'dark'); } catch {} setThemeReady(true); }, []);
  useEffect(() => {
    if (!themeReady) return; // до чтения сохранённой темы класс не трогаем (его уже поставил скрипт в <head>)
    document.documentElement.classList.toggle('dark', dark);
    let saved: string | null = null; try { saved = localStorage.getItem('pf-theme'); } catch {}
    document.documentElement.classList.toggle('light', !dark && saved === 'light');
  }, [dark, themeReady]);
  const toggle = () => { const n = !dark; setDark(n); try { localStorage.setItem('pf-theme', n ? 'dark' : 'light'); } catch {} };

  // Быстрый поиск: Ctrl/Cmd+K или «/» вне полей ввода.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
      // По физической клавише (code), а не по символу: на русской раскладке «K» даёт «л», и браузер перехватил бы Ctrl+K для своего поиска
      const isK = e.code === 'KeyK', isSlash = e.code === 'Slash' && !e.shiftKey;
      if (((e.ctrlKey || e.metaKey) && isK) || (isSlash && !typing && !e.ctrlKey && !e.metaKey)) { e.preventDefault(); setSearching(true); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Выдвижное меню (телефон): закрывается при переходе, по Esc и по тапу на затемнение; фон не прокручивается; фокус возвращается на кнопку.
  useEffect(() => { setOpen(false); setCreating(false); }, [path]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKey);
    closeRef.current?.focus();
    const opener = openRef.current;
    return () => { document.body.style.overflow = prev; document.removeEventListener('keydown', onKey); opener?.focus(); };
  }, [open]);

  // Подписи столбцов для карточного вида таблиц на телефоне; пересчитываются при любой смене содержимого страницы.
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    let raf = 0;
    const run = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => labelTables(el)); };
    run();
    const mo = new MutationObserver(run);
    mo.observe(el, { childList: true, subtree: true });
    return () => { mo.disconnect(); cancelAnimationFrame(raf); };
  }, [loading, me]);

  // Пока идёт заставка, «Загрузка» скрыта (знак уже на экране); после заставки — вращающийся знак
  if (loading) return <div className="min-h-screen grid place-items-center pf-loading"><div className="text-center"><Logo size="clamp(48px, 9vmin, 72px)" variant="loop" title="Загрузка" /><p className="muted mt-3 text-sm">Загрузка…</p></div></div>;
  if (!me) return null;
  const roleName = me.customRole?.name ?? ROLE_LABELS[me.role] ?? me.role;
  const link = (n: (typeof NAV)[number]) => (
    <Link key={n.href} href={n.href} title={n.label} className="nav-link" aria-current={path.startsWith(n.href) ? 'page' : undefined}>
      <Icon name={n.icon} /><span className="nl-label">{n.label}</span>{n.href === '/sheet-changes' && sheet.unseen > 0 && <span className="badge b-warn ml-auto" style={{ padding: '0 8px' }} aria-label={`новых изменений: ${sheet.unseen}`}>{sheet.unseen}</span>}{n.href === '/data-quality' && !!dq?.blocked && <span className="badge b-err ml-auto" style={{ padding: '0 8px' }} aria-label={`не загружено строк: ${dq.blocked}`}>{dq.blocked}</span>}
    </Link>
  );
  // Группы с заголовками; пустые (нет прав ни на один раздел) не показываются. «Главное» — без заголовка.
  const navLinks = GROUPS.map((g) => {
    const items = NAV.filter((n) => n.group === g && can(n.perm));
    if (!items.length) return null;
    return (
      <div key={g} className="nav-group" role="group" aria-label={g}>
        {g !== 'Главное' && <div className="nav-group-title nl-label">{g}</div>}
        {items.map(link)}
      </div>
    );
  });
  const account = (
    <>
      <div className="flex items-center gap-2.5 px-1">
        <span className="avatar" aria-hidden="true">{initials(me.name || me.email)}</span>
        <span className="min-w-0 leading-tight nl-label"><span className="block text-sm font-semibold truncate">{me.name}</span><span className="block text-xs muted">{roleName}</span></span>
      </div>
      <InstallButton />
      <Link href="/change-password" title="Сменить пароль" className="btn whitespace-nowrap"><Icon name="key" size={16} /><span className="nl-label">Сменить пароль</span></Link>
      <button className="btn whitespace-nowrap" title={dark ? 'Светлая тема' : 'Тёмная тема'} onClick={toggle}><Icon name={dark ? 'sun' : 'moon'} size={16} /><span className="nl-label">{dark ? 'Светлая тема' : 'Тёмная тема'}</span></button>
      <button className="btn whitespace-nowrap" title="Выйти" onClick={logout}><Icon name="logout" size={16} /><span className="nl-label">Выйти</span></button>
    </>
  );
  return (
    <div className="min-h-screen md:flex">
      {/* Телефон: верхняя панель с кнопкой меню */}
      <header className="md:hidden sticky top-0 z-30 flex items-center justify-between gap-2 px-3 py-2 border-b safe-top" style={{ borderColor: 'var(--border)', background: 'var(--panel)' }}>
        <Brand />
        <div className="flex gap-1.5">
        <button className="btn" style={{ padding: '7px 10px' }} onClick={() => setSearching(true)} aria-label="Поиск"><Icon name="search" size={20} /></button>
        <button ref={openRef} className="btn" style={{ padding: '7px 10px' }} onClick={() => setOpen(true)} aria-label="Открыть меню" aria-expanded={open} aria-controls="mobile-menu"><Icon name="menu" size={20} /></button>
        </div>
      </header>

      {open && (
        <div className="md:hidden fixed inset-0 z-40" role="dialog" aria-modal="true" aria-label="Меню" id="mobile-menu">
          <div className="absolute inset-0 drawer-backdrop" onClick={() => setOpen(false)} aria-hidden="true" />
          <div className="drawer absolute left-0 top-0 bottom-0 w-[84%] max-w-80 flex flex-col gap-1 p-4 overflow-y-auto" style={{ background: 'var(--panel)', borderRight: '1px solid var(--border)', boxShadow: 'var(--shadow-md)' }}>
            <div className="flex items-center justify-between mb-3"><Brand /><button ref={closeRef} className="btn" style={{ padding: '7px 10px' }} onClick={() => setOpen(false)} aria-label="Закрыть меню"><Icon name="close" size={18} /></button></div>
            <nav className="flex flex-col gap-0.5 flex-1" aria-label="Разделы (меню)">{navLinks}</nav>
            <div className="mt-3 pt-3 border-t flex flex-col gap-2" style={{ borderColor: 'var(--border)' }}>{account}</div>
          </div>
        </div>)}

      {/* Компьютер: постоянная боковая панель */}
      <aside className="rail hidden md:flex md:w-[76px] lg:w-64 md:h-screen md:sticky md:top-0 md:shrink-0 md:border-r p-4 flex-col gap-1 items-stretch overflow-y-auto" style={{ borderColor: 'var(--border)', background: 'var(--panel)' }}>
        <div className="mb-3"><Brand /></div>
        <button className="btn mb-3 justify-start muted font-normal" onClick={() => setSearching(true)} aria-label="Открыть поиск (Ctrl+K)"><Icon name="search" size={16} /><span className="flex-1 text-left nl-label">Поиск</span><kbd className="text-xs nl-label">Ctrl K</kbd></button>
        <nav className="flex flex-col gap-0.5 flex-1" aria-label="Разделы">{navLinks}</nav>
        <div className="mt-3 pt-3 border-t flex flex-col gap-2 items-stretch shrink-0" style={{ borderColor: 'var(--border)' }}>{account}</div>
      </aside>
      {/* Телефон: нижняя панель вкладок, как в мобильных приложениях (главные разделы + «Ещё» — полное меню) */}
      <nav className="tabbar md:hidden" aria-label="Главные разделы">
        {TAB_LEFT.map((h) => NAV.find((n) => n.href === h)!).filter((n) => can(n.perm)).map((n) => (
          <Link key={n.href} href={n.href} className="tab" aria-current={path.startsWith(n.href) ? 'page' : undefined}><Icon name={n.icon} size={22} /><span>{TAB_LABEL[n.href] ?? n.label}</span></Link>
        ))}
        {CREATE.some((c) => can(c.perm)) && (
          <button type="button" className="tab tab-create" onClick={() => setCreating(true)} aria-label="Создать" aria-expanded={creating}><span className="tab-create-dot"><Icon name="plus" size={24} /></span></button>)}
        {TAB_RIGHT.map((h) => NAV.find((n) => n.href === h)!).filter((n) => can(n.perm)).map((n) => (
          <Link key={n.href} href={n.href} className="tab" aria-current={path.startsWith(n.href) ? 'page' : undefined}><Icon name={n.icon} size={22} /><span>{TAB_LABEL[n.href] ?? n.label}</span></Link>
        ))}
        <button type="button" className="tab" onClick={() => setOpen(true)} aria-label="Ещё: полное меню" aria-expanded={open}><Icon name="menu" size={22} /><span>Ещё</span></button>
      </nav>
      {creating && (
        <div className="md:hidden fixed inset-0 z-40" role="dialog" aria-modal="true" aria-label="Создать">
          <div className="absolute inset-0 drawer-backdrop" onClick={() => setCreating(false)} aria-hidden="true" />
          <div className="sheet absolute left-3 right-3 p-3 space-y-1" style={{ bottom: 'calc(92px + env(safe-area-inset-bottom))' }}>
            <div className="flex items-center justify-between px-2 pb-1"><b>Создать</b><button className="btn" style={{ padding: '5px 9px' }} onClick={() => setCreating(false)} aria-label="Закрыть"><Icon name="close" size={16} /></button></div>
            {CREATE.filter((c) => can(c.perm)).map((c) => (
              <Link key={c.href} href={c.href} className="sheet-item" onClick={() => setCreating(false)}>
                <span className="stat-icon" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}><Icon name={c.icon} size={18} /></span>
                <span className="min-w-0"><span className="block font-semibold">{c.label}</span><span className="block text-xs muted">{c.hint}</span></span>
              </Link>))}
          </div>
        </div>)}
      {searching && <GlobalSearch nav={NAV} onClose={() => setSearching(false)} />}
      <main ref={mainRef} className="flex-1 p-4 md:p-8 min-w-0 max-w-[1600px] max-md:pb-28">{children}</main>
    </div>
  );
}
