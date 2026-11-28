'use client';
import { useEffect, useRef } from 'react';
import { api } from './api';

/** Границы частоты проверки: 5 с, пока человек работает с экраном; до 15 с, если экран открыт, но им не пользуются. */
export const LIVE_MIN_MS = 5000;
export const LIVE_MAX_MS = 15000;
const ACTIVE_WINDOW_MS = 60_000;   // «работает» = мышь, клавиатура, касание или прокрутка за последнюю минуту

/**
 * «Мгновенное» обновление экрана: время от времени спрашивает у сервера версию данных (номер последней записи журнала —
 * она меняется при ЛЮБОЙ правке: в приложении, у другого пользователя или из Google Sheets) и, если версия изменилась, вызывает onChange.
 * Частота адаптивная: 5 с при активной работе и сразу после изменения, при бездействии плавно растёт до 15 с.
 * Пока вкладка скрыта, опрос не идёт; при возвращении на вкладку проверка делается сразу.
 */
export function useLiveRefresh(onChange: () => void, minMs = LIVE_MIN_MS, maxMs = LIVE_MAX_MS) {
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    let last: string | null = null, stopped = false, busy = false;
    let delay = minMs, lastActive = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => { clearTimeout(timer); if (!stopped) timer = setTimeout(tick, delay); };
    const tick = async () => {
      if (stopped) return;
      if (document.hidden || busy) return schedule();
      busy = true;
      let changed = false;
      try {
        const r = await api<{ v: string }>('GET', '/sheet-sync/version');
        changed = last !== null && r.v !== last;
        if (changed) cb.current();
        last = r.v;
      } catch { /* сеть или сессия — повторим на следующем такте */ } finally { busy = false; }
      const active = Date.now() - lastActive < ACTIVE_WINDOW_MS;
      delay = changed || active ? minMs : Math.min(maxMs, Math.round(delay * 1.5));
      schedule();
    };
    const onActivity = () => {
      const wasSlow = delay > minMs;
      lastActive = Date.now();
      if (wasSlow) { delay = minMs; schedule(); }   // человек вернулся к экрану — снова часто
    };
    const vis = () => { if (!document.hidden) { lastActive = Date.now(); delay = minMs; tick(); } };
    const evs = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

    tick();
    evs.forEach((e) => window.addEventListener(e, onActivity, { passive: true }));
    document.addEventListener('visibilitychange', vis);
    return () => {
      stopped = true; clearTimeout(timer);
      evs.forEach((e) => window.removeEventListener(e, onActivity));
      document.removeEventListener('visibilitychange', vis);
    };
  }, [minMs, maxMs]);
}
