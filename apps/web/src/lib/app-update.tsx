'use client';
import { useEffect, useState } from 'react';

/**
 * Обновление в фоне: сайт сам узнаёт, что на сервере вышла новая версия, и переходит на неё незаметно —
 * при следующем переходе по ссылке (страница открывается уже новой версией) или сразу, если вкладка/приложение свёрнуты.
 * Открытую форму посреди работы не перезагружаем. Данные на экранах и так обновляются без перезагрузки (поток событий).
 * Служебный скрипт (push, «Поделиться») обновляется сам.
 */
const MINE = process.env.NEXT_PUBLIC_BUILD_ID ?? 'dev';
const CHECK_MS = 3 * 60_000;

export function AppUpdate() {
  useEffect(() => {
    if (MINE === 'dev') return;
    let pending = false;
    const apply = () => { if (pending && document.hidden) location.reload(); };
    const check = async () => {
      if (pending) return apply();
      try {
        const r = await fetch('/build-id', { cache: 'no-store' });
        const { id } = (await r.json()) as { id?: string };
        if (id && id !== MINE) {
          pending = true;
          document.documentElement.dataset.update = 'ready';
          navigator.serviceWorker?.getRegistration().then((reg) => reg?.update()).catch(() => {});
          apply();
        }
      } catch { /* нет связи — проверим позже */ }
    };
    // Переход по своей ссылке при готовом обновлении — полной загрузкой: новая страница придёт уже новой версией
    const onClick = (e: MouseEvent) => {
      if (!pending || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement | null)?.closest?.('a');
      if (!a || a.target || a.hasAttribute('download')) return;
      const url = new URL(a.href, location.href);
      if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
      e.preventDefault();
      location.assign(url.href);
    };
    const onVis = () => { if (document.hidden) apply(); else check(); };
    // После обновления сервера старые части страницы могут пропасть — тихо загрузить заново (один раз)
    const onErr = (ev: ErrorEvent | PromiseRejectionEvent) => {
      const m = String((ev as ErrorEvent).message ?? (ev as PromiseRejectionEvent).reason?.message ?? (ev as PromiseRejectionEvent).reason ?? '');
      if (!/ChunkLoadError|Loading chunk|Failed to fetch dynamically imported module|Importing a module script failed/i.test(m)) return;
      if (sessionStorage.getItem('pf-chunk-reload') === MINE) return;
      sessionStorage.setItem('pf-chunk-reload', MINE);
      location.reload();
    };
    const t = setInterval(() => { if (!document.hidden) check(); }, CHECK_MS);
    document.addEventListener('click', onClick, true);
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', check);
    window.addEventListener('pf-live-open', check);   // поток событий переподключился (сервер перезапущен — вероятно, обновление)
    window.addEventListener('error', onErr);
    window.addEventListener('unhandledrejection', onErr);
    check();
    return () => {
      clearInterval(t);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', check);
      window.removeEventListener('pf-live-open', check);
      window.removeEventListener('error', onErr);
      window.removeEventListener('unhandledrejection', onErr);
    };
  }, []);
  return null;
}

/** Последняя версия Android-приложения (clients/android, APP_VERSION_CODE) и версия приложения для компьютера, с которой оно обновляется само. */
export const ANDROID_LATEST = 2;
const DESKTOP_AUTO_FROM = [1, 1, 0];

/**
 * Приложение-обёртка устарело (Android — ставится из файла, сам себя заменить не может; старое приложение для компьютера
 * ещё без автообновления) — одна ненавязчивая плашка «Обновите приложение». Новое приложение для компьютера обновляется само.
 */
export function AppShellUpdate() {
  const [kind, setKind] = useState<'android' | 'desktop' | null>(null);
  useEffect(() => {
    try {
      const q = new URLSearchParams(location.search);
      if (q.get('app') === 'android') localStorage.setItem('pf-app', `android:${q.get('v') ?? '1'}`);
      else if (document.referrer.startsWith('android-app://uz.toppro.finance') && !localStorage.getItem('pf-app')) localStorage.setItem('pf-app', 'android:1');
      const saved = localStorage.getItem('pf-app');
      const dismissed = localStorage.getItem('pf-app-dismissed');
      if (saved?.startsWith('android:') && Number(saved.split(':')[1]) < ANDROID_LATEST && dismissed !== `android:${ANDROID_LATEST}`) setKind('android');
      const m = navigator.userAgent.match(/(?:procurement-finance-desktop|Procurement ?Finance)\/(\d+)\.(\d+)\.(\d+)/i);
      if (m && /Electron\//.test(navigator.userAgent)) {
        const v = [Number(m[1]), Number(m[2]), Number(m[3])];
        const old = v[0]! < DESKTOP_AUTO_FROM[0]! || (v[0] === DESKTOP_AUTO_FROM[0] && v[1]! < DESKTOP_AUTO_FROM[1]!);
        if (old && dismissed !== 'desktop') setKind('desktop');
      }
    } catch { /* localStorage недоступен */ }
  }, []);
  if (!kind) return null;
  const close = () => { try { localStorage.setItem('pf-app-dismissed', kind === 'android' ? `android:${ANDROID_LATEST}` : 'desktop'); } catch {} setKind(null); };
  return (
    <div className="app-update panel" role="status">
      <span className="text-sm">{kind === 'android' ? '📲 Вышло обновление приложения: «Поделиться» файлом и push-уведомления.' : '💻 Новое приложение для компьютера: уведомления и обновление само, в фоне. Установите один раз поверх старого.'}</span>
      <a className="btn btn-primary" href={kind === 'android' ? '/downloads/ProcurementFinance.apk' : '/install'} onClick={kind === 'desktop' ? undefined : close}>{kind === 'android' ? 'Обновить' : 'Скачать'}</a>
      <button type="button" className="btn" onClick={close} aria-label="Скрыть">✕</button>
    </div>
  );
}
