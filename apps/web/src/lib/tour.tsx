'use client';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Permission } from '@pf/shared';

/**
 * Подсказки для новых пользователей: при первом входе — короткое знакомство с сайтом, шаг за шагом.
 * Нужный элемент подсвечивается, рядом — 2–3 предложения, что это и зачем. Шаги зависят от прав: каждый видит только свои разделы.
 * Показывается один раз на сотрудника (отметка на сервере), заново — кнопка «Подсказки» в меню.
 */
type Ctx = { all: boolean };
type Step = { id: string; title: string; text: string | ((c: Ctx) => string); href?: string; target?: string; perm?: Permission };

const navTarget = (href: string) => `aside a[href="${href}"], .tabbar a[href="${href}"]`;

const STEPS: Step[] = [
  { id: 'welcome', title: 'Добро пожаловать!', text: 'Здесь ведётся учёт договоров с поставщиками и оплат по ним: сумма договора, сколько оплачено и какой остался долг. Покажем главное за минуту — нажимайте «Далее».' },
  { id: 'upload', title: 'Загрузить договор', href: '/upload', target: '[data-tour="upload"]', text: 'Главная кнопка. Выберите PDF, Word или фото договора, спецификации или доп. соглашения — номер, дата, поставщик, ИНН, сумма и товары прочитаются сами. Проверьте данные и сохраните.' },
  { id: 'search', title: 'Поиск по сайту', target: '[data-tour="search"]', text: 'Ищет всё сразу: номер договора, поставщика, ИНН, товар, номер заказа, служебную записку, платёж. Быстрый вызов — Ctrl+K. Можно набирать в любой раскладке.' },
  { id: 'bell', title: 'Уведомления', target: '[data-tour="bell"]', text: 'Колокольчик — ваши уведомления: записки на согласование, оплаты, напоминания. Нажмите его и «Включить уведомления на этом устройстве» — они будут приходить на телефон и компьютер, даже когда сайт закрыт.' },
  { id: 'dashboard', title: 'Dashboard', href: '/dashboard', text: 'Сводка на одном экране: сумма договоров, сколько оплачено, долг поставщикам, что оплатить на этой неделе и что требует внимания.' },
  { id: 'contracts', title: 'Договоры', href: '/contracts', text: (c) => `${c.all ? 'Все договоры компании.' : 'Ваши договоры — загруженные вами на сайте или через Telegram.'} Сверху — фильтр «Оплачено полностью / Частичная оплата / Долг». Нажмите на договор — откроется карточка: платежи, документы, товары, доп. соглашения, комментарии.` },
  { id: 'suppliers', title: 'Контрагенты', href: '/suppliers', text: 'Поставщики: реквизиты (копируются одной кнопкой), договоры, долг и акт сверки в PDF или Excel.' },
  { id: 'projects', title: 'Проекты и заказы', href: '/projects', text: 'Введите номер заказа или проекта — увидите все договоры по нему, поставщиков, сколько закуплено и сколько денег уже ушло.' },
  { id: 'prices', title: 'История цен', href: '/prices', text: 'Почём и у кого покупали товар: последняя и самая низкая цена, поставщики от дешёвого к дорогому, изменение к прошлой покупке.' },
  { id: 'payments', title: 'Платежи', href: '/payments', text: 'Оплаты поставщикам. После подтверждения платёж сразу входит в «Оплачено» — на дашборде, в договоре и в Google Таблице.' },
  { id: 'requests', title: 'Заявки на оплату', href: '/payment-requests', text: 'Просьба оплатить договор: кто просит, сколько и к какому сроку. После оплаты заявка отмечается «Оплачено».' },
  { id: 'memos', title: 'Служебные записки', href: '/memos', text: 'Записка на оплату создаётся из карточки договора или контрагента и печатается в PDF. Статус виден сразу; согласовать можно на сайте и кнопками в Telegram.' },
  { id: 'calendar', title: 'Календарь платежей', href: '/calendar', text: 'План оплат по неделям: что и кому нужно заплатить и сколько уже оплачено по плану.' },
  { id: 'reconciliation', title: 'Сверка', href: '/reconciliation', text: 'Сверка оплат с реестром: расхождения видны сразу, их можно разобрать и закрыть.' },
  { id: 'bank', title: 'Сверка с банком', href: '/bank', text: 'Загрузите выписку банка — строки сами сопоставятся с заявками; «Провести все совпавшие» проведёт платежи одной кнопкой.' },
  { id: 'reports', title: 'Отчёты', href: '/reports', text: 'Выгрузки в Excel и PDF: долги, платежи, план и факт за период.' },
  { id: 'users', title: 'Администрирование', href: '/users', perm: 'users.view', target: 'aside [data-tour="account"]', text: 'Пользователи, роли и права, уведомления и состояние системы — в меню профиля: нажмите на своё имя внизу меню.' },
  { id: 'telegram', title: 'Бот в Telegram', text: 'Почти всё можно делать с телефона: отправьте боту файл договора, платёжки или накладной — он разберёт сам. Команды: /find — найти договор, /debt — долги, /akt — акт сверки, /price — цены, /help — все команды.' },
  { id: 'account', title: 'Меню профиля', target: 'aside [data-tour="account"]', text: 'Нажмите на своё имя — откроется меню: смена пароля и вход с кодом, «Открыть на телефоне» и «Мои устройства», тёмная тема, крупный шрифт, установка приложения, «Подсказки» и выход. На компьютере можно входить по QR-коду с телефона.' },
  { id: 'done', title: 'Готово!', text: 'Начните с кнопки «Загрузить договор». Если что-то забудется — откройте «Подсказки» в меню.' },
];

const visible = (el: Element | null): el is HTMLElement => {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};
const findTarget = (sel?: string) => (sel ? Array.from(document.querySelectorAll(sel)).find(visible) ?? null : null) as HTMLElement | null;

export function Tour({ nav, can, all, onClose }: { nav: string[]; can: (p: Permission) => boolean; all: boolean; onClose: () => void }) {
  const steps = useMemo(() => STEPS.filter((s) => (!s.href || nav.includes(s.href)) && (!s.perm || can(s.perm))), [nav, can]);
  const [i, setI] = useState(0);
  const [rect, setRect] = useState<DOMRect | null>(null);
  // Размер окна сразу (компонент только в браузере) — чтобы первая позиция была верной и не «прилетала» из угла
  const [vw, setVw] = useState(() => window.innerWidth), [vh, setVh] = useState(() => window.innerHeight);
  const reduced = useMemo(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches, []);
  const [leaving, setLeaving] = useState(false);
  // Закрытие — с плавным исчезновением
  const close = useCallback(() => { setLeaving(true); setTimeout(onClose, reduced ? 0 : 220); }, [onClose, reduced]);
  const cardRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const [cardH, setCardH] = useState(220);
  const step = steps[i]!;
  const last = i === steps.length - 1;

  const sel = step.target ?? (step.href ? navTarget(step.href) : undefined);
  const measure = useCallback(() => {
    setVw(window.innerWidth); setVh(window.innerHeight);
    const el = findTarget(sel);
    setRect(el ? el.getBoundingClientRect() : null);
  }, [sel]);

  useLayoutEffect(() => {
    findTarget(sel)?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduced ? 'auto' : 'smooth' });   // пока прокручивается — подсветка едет следом (scroll → measure)
    measure();
  }, [measure, sel, reduced]);
  useLayoutEffect(() => { if (cardRef.current) setCardH(cardRef.current.offsetHeight); });
  useEffect(() => {
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => { window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true); };
  }, [measure]);
  useEffect(() => { nextRef.current?.focus(); }, [i]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'ArrowRight') setI((n) => Math.min(n + 1, steps.length - 1));
      else if (e.key === 'ArrowLeft') setI((n) => Math.max(n - 1, 0));
    };
    document.addEventListener('keydown', onKey);   // прокрутку страницы не блокируем: подсветка следует за элементом
    return () => document.removeEventListener('keydown', onKey);
  }, [close, steps.length]);

  // Где карточка: справа от пункта бокового меню, иначе под элементом (или над ним, если снизу мало места); без элемента — по центру.
  // Всё в пикселях — тогда между шагами карточка и подсветка плавно переезжают (CSS-переходы left/top/width/height).
  const W = Math.min(380, vw - 24), PAD = 6, GAP = 12;
  let pos: { left: number; top: number } = { left: Math.max(12, (vw - W) / 2), top: Math.max(12, (vh - cardH) / 2) };
  if (rect && vw) {
    const clampTop = (t: number) => Math.max(12, Math.min(t, vh - cardH - 12));
    const clampLeft = (l: number) => Math.max(12, Math.min(l, vw - W - 12));
    if (rect.right + GAP + W + 12 <= vw && rect.left < 320 && rect.width < 320) pos = { left: rect.right + PAD + GAP, top: clampTop(rect.top - 8) };
    else if (rect.bottom + PAD + GAP + cardH + 12 <= vh) pos = { left: clampLeft(rect.left + rect.width / 2 - W / 2), top: rect.bottom + PAD + GAP };
    else pos = { left: clampLeft(rect.left + rect.width / 2 - W / 2), top: Math.max(12, rect.top - PAD - GAP - cardH) };
  }
  const text = typeof step.text === 'function' ? step.text({ all }) : step.text;

  return (
    <div className={`tour${leaving ? ' tour-leaving' : ''}`} data-testid="tour">
      {/* затемнение с «окном» вокруг подсвеченного элемента; клики по странице во время подсказок не проходят */}
      <div className="tour-block" aria-hidden="true" />
      {/* одна подсветка на все шаги: без элемента она сжимается в точку в центре (остаётся только затемнение) — переход плавный */}
      <div className={`tour-spot${rect ? '' : ' tour-spot-none'}`} aria-hidden="true"
        style={rect ? { left: rect.left - PAD, top: rect.top - PAD, width: rect.width + PAD * 2, height: rect.height + PAD * 2 } : { left: vw / 2, top: vh / 2, width: 0, height: 0 }} />
      <div ref={cardRef} className="tour-card" role="dialog" aria-modal="true" aria-labelledby="tour-title" aria-describedby="tour-text" style={{ ...pos, width: W }}>
        <div className="flex items-center justify-between gap-2 mb-1">
          <span className="muted text-xs">{i + 1} из {steps.length}</span>
          <button type="button" className="tour-skip" onClick={close}>Пропустить</button>
        </div>
        <div className="tour-bar" aria-hidden="true"><span style={{ width: `${((i + 1) / steps.length) * 100}%` }} /></div>
        <div key={step.id} className="tour-body">
          <h2 id="tour-title" className="font-semibold text-lg mt-2">{step.title}</h2>
          <p id="tour-text" className="text-sm mt-1" style={{ lineHeight: 1.5 }}>{text}</p>
        </div>
        <div className="flex justify-end gap-2 mt-3">
          {i > 0 && <button type="button" className="btn" onClick={() => setI(i - 1)}>← Назад</button>}
          <button ref={nextRef} type="button" className="btn btn-primary" onClick={() => (last ? close() : setI(i + 1))}>{last ? 'Готово' : 'Далее →'}</button>
        </div>
      </div>
    </div>
  );
}
