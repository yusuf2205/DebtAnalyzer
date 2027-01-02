'use client';
import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from './icons';
import { isMobileUa, SendToDevice } from './devices';
import { InstallButton } from './install';
import type { NavEntry } from './nav';

/**
 * Меню профиля (нажатие на своё имя внизу меню): безопасность (пароль, вход с кодом), администрирование
 * (Пользователи, Роли и права, Уведомления, Система — у кого есть права), вид (тема, шрифт), приложение, подсказки, выход.
 * Открывается поверх страницы рядом с кнопкой; закрывается по Esc, щелчку мимо и при переходе на другую страницу.
 */
export function AccountMenu(p: {
  name: string; email: string; role: string; initials: string; admin: NavEntry[]; path: string;
  dark: boolean; onTheme: () => void; big: boolean; onFont: () => void; onTour: () => void; onLogout: () => void;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties>({});
  const [sending, setSending] = useState(false);   // «Открыть на телефоне / на компьютере»
  const [mobile, setMobile] = useState(false);
  useEffect(() => { setMobile(isMobileUa()); }, []);

  useEffect(() => { setOpen(false); }, [p.path]);
  // Где меню: над кнопкой (широкая панель, телефон) или справа от неё (узкая панель с иконками на планшете)
  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const r = btn.current.getBoundingClientRect();
    const W = Math.min(300, window.innerWidth - 24);
    setPos(r.width < 100
      ? { left: r.right + 10, bottom: Math.max(12, window.innerHeight - r.bottom), width: W }
      : { left: Math.max(12, Math.min(r.left, window.innerWidth - W - 12)), bottom: window.innerHeight - r.top + 8, width: W });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); btn.current?.focus(); } };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (box.current?.contains(t) || btn.current?.contains(t)) return;
      if ((t as HTMLElement).closest?.('[role="dialog"][aria-modal="true"]')) return;   // окно «Установить приложение» поверх меню
      setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', onDown); };
  }, [open]);

  const item = (icon: ReactNode, label: string) => <>{icon}<span className="flex-1 text-left">{label}</span></>;
  const emoji = (e: string) => <span aria-hidden="true" style={{ width: 16, textAlign: 'center', fontSize: 14 }}>{e}</span>;
  return (
    <div className="relative">
      <button ref={btn} type="button" className="account-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="dialog" aria-label={`Меню профиля: ${p.name}`} title="Профиль и настройки" data-tour="account">
        <span className="avatar" aria-hidden="true">{p.initials}</span>
        <span className="min-w-0 leading-tight nl-label text-left flex-1"><span className="block text-sm font-semibold truncate">{p.name}</span><span className="block text-xs muted truncate">{p.role}</span></span>
        <span className="nl-label muted text-xs" aria-hidden="true">{open ? '▾' : '▴'}</span>
      </button>
      {open && (
        <div ref={box} className="account-menu" role="dialog" aria-label="Профиль" style={pos}>
          <div className="flex items-center gap-2.5 px-3 pt-3 pb-2">
            <span className="avatar" aria-hidden="true">{p.initials}</span>
            <span className="min-w-0 leading-tight"><span className="block text-sm font-semibold truncate">{p.name}</span><span className="block text-xs muted truncate">{p.email}</span><span className="block text-xs muted">{p.role}</span></span>
          </div>

          <div className="am-group" role="group" aria-label="Безопасность">
            <div className="am-title">Безопасность</div>
            <Link href="/change-password" className="am-item">{item(<Icon name="key" size={16} />, 'Сменить пароль')}</Link>
            <Link href="/change-password#two-factor" className="am-item">{item(<Icon name="shield" size={16} />, 'Вход с кодом')}</Link>
          </div>

          {p.admin.length > 0 && (
            <div className="am-group" role="group" aria-label="Администрирование">
              <div className="am-title">Администрирование</div>
              {p.admin.map((n) => <Link key={n.href} href={n.href} className="am-item" aria-current={p.path.startsWith(n.href) ? 'page' : undefined}>{item(<Icon name={n.icon} size={16} />, n.label)}</Link>)}
            </div>)}

          <div className="am-group" role="group" aria-label="Устройства">
            <div className="am-title">Устройства</div>
            <button type="button" className="am-item" onClick={() => { setOpen(false); setSending(true); }}>{item(emoji(mobile ? '💻' : '📱'), mobile ? 'Открыть на компьютере' : 'Открыть на телефоне')}</button>
            {mobile && <Link href="/link" className="am-item">{item(emoji('🔳'), 'Сканировать QR-код')}</Link>}
            <Link href="/devices" className="am-item" aria-current={p.path.startsWith('/devices') ? 'page' : undefined}>{item(emoji('🖥'), 'Мои устройства')}</Link>
          </div>

          <div className="am-group" role="group" aria-label="Вид">
            <div className="am-title">Вид</div>
            <button type="button" className="am-item" onClick={p.onTheme}>{item(<Icon name={p.dark ? 'sun' : 'moon'} size={16} />, p.dark ? 'Светлая тема' : 'Тёмная тема')}</button>
            <button type="button" className="am-item" aria-pressed={p.big} onClick={p.onFont}>{item(<span aria-hidden="true" className="font-semibold" style={{ width: 16, textAlign: 'center' }}>{p.big ? 'A' : 'A+'}</span>, p.big ? 'Обычный шрифт' : 'Крупный шрифт')}</button>
          </div>

          <div className="am-group" role="group" aria-label="Приложение">
            <div className="am-title">Приложение</div>
            <InstallButton variant="menu" />
            <button type="button" className="am-item" onClick={() => { setOpen(false); p.onTour(); }}>{item(<span aria-hidden="true" className="font-semibold" style={{ width: 16, textAlign: 'center' }}>?</span>, 'Подсказки')}</button>
          </div>

          <div className="am-group">
            <button type="button" className="am-item am-danger" onClick={p.onLogout}>{item(<Icon name="logout" size={16} />, 'Выйти')}</button>
          </div>
        </div>)}
      {sending && <SendToDevice onClose={() => setSending(false)} />}
    </div>
  );
}
