import type { Permission } from '@pf/shared';
import type { IconName } from './icons';

// Только реально работающие разделы, сгруппированные по смыслу (порядок групп — порядок в меню).
export const GROUPS = ['Главное', 'Учёт', 'Оплата', 'Контроль', 'Данные', 'Администрирование'] as const;
export type Group = (typeof GROUPS)[number];
export type NavEntry = { href: string; label: string; perm: Permission; icon: IconName; group: Group };

/** Пункты меню. Видимость: право perm у пользователя И пункт не скрыт для его роли («Роли и права» → «Меню»). */
export const NAV: NavEntry[] = [
  { href: '/dashboard', label: 'Dashboard', perm: 'dashboard.view', icon: 'dashboard', group: 'Главное' },
  // Самая частая операция — сразу под Dashboard и выделена цветом (см. .nav-cta); ещё — кнопка в шапке и первая в «+» на телефоне
  { href: '/upload', label: 'Загрузить договор', perm: 'payments.create', icon: 'upload', group: 'Главное' },
  { href: '/suppliers', label: 'Контрагенты', perm: 'suppliers.view', icon: 'suppliers', group: 'Учёт' },
  { href: '/contracts', label: 'Договоры', perm: 'contracts.view', icon: 'contracts', group: 'Учёт' },
  { href: '/projects', label: 'Проекты и заказы', perm: 'contracts.view', icon: 'folder', group: 'Учёт' },
  { href: '/prices', label: 'История цен', perm: 'contracts.view', icon: 'reports', group: 'Учёт' },
  { href: '/payments', label: 'Платежи', perm: 'payments.view', icon: 'payments', group: 'Учёт' },
  { href: '/payment-requests', label: 'Заявки на оплату', perm: 'payments.view', icon: 'request', group: 'Оплата' },
  { href: '/memos', label: 'Служебные записки', perm: 'payments.view', icon: 'memo', group: 'Оплата' },
  { href: '/calendar', label: 'Календарь платежей', perm: 'plans.view', icon: 'calendar', group: 'Оплата' },
  { href: '/reconciliation', label: 'Сверка', perm: 'reconciliation.view', icon: 'check', group: 'Контроль' },
  { href: '/bank', label: 'Сверка с банком', perm: 'reconciliation.view', icon: 'bank', group: 'Контроль' },
  { href: '/reports', label: 'Отчёты', perm: 'reports.view', icon: 'reports', group: 'Контроль' },
  { href: '/data-quality', label: 'Качество данных', perm: 'import.view', icon: 'check', group: 'Контроль' },
  { href: '/imports', label: 'Импорт', perm: 'import.view', icon: 'import', group: 'Данные' },
  { href: '/google', label: 'Google Sheets', perm: 'integrations.manage', icon: 'sheet', group: 'Данные' },
  { href: '/sheet-changes', label: 'Изменения из Google', perm: 'sheets.changes', icon: 'sheet', group: 'Данные' },
  { href: '/fx', label: 'Курсы валют', perm: 'fx.view', icon: 'fx', group: 'Данные' },
  { href: '/users', label: 'Пользователи', perm: 'users.view', icon: 'users', group: 'Администрирование' },
  { href: '/roles', label: 'Роли и права', perm: 'roles.manage', icon: 'shield', group: 'Администрирование' },
  { href: '/notifications', label: 'Уведомления', perm: 'settings.manage', icon: 'bell', group: 'Администрирование' },
  { href: '/system', label: 'Система', perm: 'settings.manage', icon: 'system', group: 'Администрирование' },
];
