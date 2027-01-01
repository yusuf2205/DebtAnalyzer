'use client';
import { useEffect, useRef } from 'react';
import { api } from './api';

/** Границы частоты запасного опроса: 5 с, пока человек работает с экраном; до 15 с, если экраном не пользуются. */
export const LIVE_MIN_MS = 5000;
export const LIVE_MAX_MS = 15000;
const ACTIVE_WINDOW_MS = 60_000;   // «работает» = мышь, клавиатура, касание или прокрутка за последнюю минуту
const STREAM_SAFETY_MS = 60_000;   // при живом потоке опрос — лишь страховка раз в минуту

// ---- Один поток событий на вкладку (Server-Sent Events), общий для всех экранов ----
type Sub = (v: string) => void;
const subs = new Set<Sub>();
let es: EventSource | null = null;
let streamOpen = false;
let lastStreamV: string | null = null;

function ensureStream() {
  if (es || typeof EventSource === 'undefined') return;
  es = new EventSource('/api/sheet-sync/stream');
  // (пере)подключение потока — например, после обновления сервера: повод проверить, не вышла ли новая версия сайта
  es.onopen = () => { streamOpen = true; window.dispatchEvent(new Event('pf-live-open')); };
  es.onerror = () => { streamOpen = false; };   // браузер переподключится сам (retry: 3 с), пока работает запасной опрос
  es.onmessage = (e) => {
    streamOpen = true;
    const v = String(e.data);
    if (v === lastStreamV) return;
    lastStreamV = v;
    subs.forEach((f) => f(v));
  };
}
/**
 * Подписка на новые версии данных и в скрытой/свёрнутой вкладке (колокольчик и всплывающие уведомления на компьютере).
 * Поток остаётся открытым, пока есть подписчики. Возвращает отписку.
 */
export function onLiveVersion(f: (v: string) => void): () => void {
  subs.add(f);
  ensureStream();
  return () => { subs.delete(f); setTimeout(dropStream, 2000); };
}
function dropStream() {
  if (subs.size || !es) return;
  es.close(); es = null; streamOpen = false; lastStreamV = null;
}

/**
 * Обновление экрана без перезагрузки. Сервер сообщает новую версию данных (номер последней записи журнала — она меняется
 * при ЛЮБОЙ правке: в приложении, у другого пользователя, из Google Sheets или банка) — экран перечитывает данные за ~1 с.
 * Запасной путь — опрос версии: 5 с при активной работе, до 15 с при бездействии; при живом потоке — раз в минуту.
 * Пока вкладка скрыта, опрос не идёт; при возвращении на вкладку проверка делается сразу.
 */
export function useLiveRefresh(onChange: () => void, minMs = LIVE_MIN_MS, maxMs = LIVE_MAX_MS) {
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    // Исходная версия — последняя известная потоку: данные экрана читаются уже после неё, поэтому любая следующая версия —
    // повод перечитать. Иначе экран, подписавшийся позже первого сообщения, принял бы первую новую версию за исходную.
    let last: string | null = lastStreamV, stopped = false, busy = false;
    let delay = minMs, lastActive = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;

    // Новая версия (из потока или опроса): первая — только запоминается, следующие — перечитать экран
    const seen = (v: string) => {
      const changed = last !== null && v !== last;
      last = v;
      if (changed) cb.current();
      return changed;
    };

    const schedule = () => { clearTimeout(timer); if (!stopped) timer = setTimeout(tick, streamOpen ? STREAM_SAFETY_MS : delay); };
    const tick = async () => {
      if (stopped) return;
      if (document.hidden || busy) return schedule();
      busy = true;
      let changed = false;
      try { changed = seen((await api<{ v: string }>('GET', '/sheet-sync/version')).v); }
      catch { /* сеть или сессия — повторим на следующем такте */ } finally { busy = false; }
      const active = Date.now() - lastActive < ACTIVE_WINDOW_MS;
      delay = changed || active ? minMs : Math.min(maxMs, Math.round(delay * 1.5));
      schedule();
    };
    const onActivity = () => {
      const wasSlow = delay > minMs;
      lastActive = Date.now();
      if (wasSlow && !streamOpen) { delay = minMs; schedule(); }   // человек вернулся к экрану — снова часто
    };
    const vis = () => { if (!document.hidden) { lastActive = Date.now(); delay = minMs; tick(); } };
    const evs = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;
    const sub: Sub = (v) => { if (!document.hidden) seen(v); };

    subs.add(sub);
    ensureStream();
    tick();
    evs.forEach((e) => window.addEventListener(e, onActivity, { passive: true }));
    document.addEventListener('visibilitychange', vis);
    return () => {
      stopped = true; clearTimeout(timer);
      subs.delete(sub);
      setTimeout(dropStream, 2000);   // при переходе между экранами поток не рвём: новый экран подпишется сразу
      evs.forEach((e) => window.removeEventListener(e, onActivity));
      document.removeEventListener('visibilitychange', vis);
    };
  }, [minMs, maxMs]);
}
