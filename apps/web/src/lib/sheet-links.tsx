'use client';
import { useEffect, useState } from 'react';
import { api } from './api';
import { useSession } from './session';

export type SheetLink = { name: string; url: string };

/** Ссылки на подключённые Google Таблицы (полный реестр договоров). */
export function useSheetLinks() {
  const { can } = useSession();
  const [links, setLinks] = useState<SheetLink[]>([]);
  useEffect(() => { if (can('contracts.view')) api<SheetLink[]>('GET', '/google/sheet-links').then(setLinks).catch(() => {}); }, [can]);
  return links;
}

/** Кнопка «Google Таблица»: открывает таблицу в новой вкладке. Ничего не показывает, если таблица не подключена. */
export function SheetLinks({ className = 'btn', title }: { className?: string; title?: string }) {
  const links = useSheetLinks();
  if (!links.length) return null;
  return <>{links.map((l) => (
    <a key={l.url} className={className} href={l.url} target="_blank" rel="noreferrer" title={title ?? 'Открыть Google Таблицу в новой вкладке. Доступ к таблице выдаёт администратор в Google.'}>
      {links.length > 1 ? `Google Таблица: ${l.name}` : 'Google Таблица'} ↗
    </a>))}</>;
}
