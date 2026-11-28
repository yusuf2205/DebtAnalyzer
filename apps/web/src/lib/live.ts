'use client';
import { useEffect, useRef } from 'react';
import { api } from './api';

/**
 * «Мгновенное» обновление экрана: раз в несколько секунд спрашивает у сервера версию данных (номер последней записи журнала —
 * она меняется при ЛЮБОЙ правке: в приложении, у другого пользователя или из Google Sheets) и, если версия изменилась, вызывает onChange.
 * Пока вкладка скрыта, опрос не идёт; при возвращении на вкладку проверка делается сразу.
 */
export function useLiveRefresh(onChange: () => void, intervalMs = 7000) {
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    let last: string | null = null, stopped = false, busy = false;
    const tick = async () => {
      if (stopped || busy || document.hidden) return;
      busy = true;
      try {
        const r = await api<{ v: string }>('GET', '/sheet-sync/version');
        if (last !== null && r.v !== last) cb.current();
        last = r.v;
      } catch { /* сеть или сессия — повторим на следующем такте */ } finally { busy = false; }
    };
    tick();
    const t = setInterval(tick, intervalMs);
    const vis = () => { if (!document.hidden) tick(); };
    document.addEventListener('visibilitychange', vis);
    return () => { stopped = true; clearInterval(t); document.removeEventListener('visibilitychange', vis); };
  }, [intervalMs]);
}
