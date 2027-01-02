'use client';
import type { Permission } from '@pf/shared';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, setCsrf, type Me } from './api';
import { clearOfflineData } from './offline';

interface Ctx { me: Me | null; loading: boolean; can: (p: Permission) => boolean; logout: () => Promise<void>; refresh: () => Promise<void> }
/** Страницы без входа: вход и «Установить приложение» (ссылку можно переслать сотруднику до первого входа). */
const PUBLIC_PATHS = ['/login', '/install', '/tg'];   // /tg — мини-приложение Telegram, входит само по подписи Telegram
const SessionCtx = createContext<Ctx>(null as unknown as Ctx);
export const useSession = () => useContext(SessionCtx);

/** Куда вернуться после входа (только страница этого сайта). */
export function afterLogin(fallback = '/dashboard') {
  try {
    const v = sessionStorage.getItem('pf-after-login'); sessionStorage.removeItem('pf-after-login');
    if (v && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/login')) return v;
  } catch {}
  return fallback;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const router = useRouter();
  const path = usePathname();

  const refresh = useCallback(async () => {
    try {
      const r = await api<{ user: Me }>('GET', '/auth/me');
      setCsrf(r.user.csrfToken); setMe(r.user);
      if (r.user.mustChangePassword && path !== '/change-password') router.replace('/change-password');
    } catch (e) {
      setMe(null);
      if (e instanceof ApiError && e.status === 401 && path !== '/login') {
        // после входа — вернуться сюда (например, к QR-коду с компьютера: секрет в «#», он сохраняется только здесь)
        try { const back = location.pathname + location.search + location.hash; if (back !== '/dashboard' && back !== '/') sessionStorage.setItem('pf-after-login', back); } catch {}
        router.replace('/login');
      }
    } finally { setLoading(false); }
  }, [path, router]);

  useEffect(() => { if (PUBLIC_PATHS.includes(path)) { setLoading(false); return; } refresh(); }, [refresh, path]);

  const logout = useCallback(async () => {
    try { await api('POST', '/auth/logout'); } catch {}
    await clearOfflineData();   // сохранённые для просмотра без интернета данные не остаются на устройстве
    setMe(null); router.replace('/login');
  }, [router]);
  const value: Ctx = { me, loading, can: (p) => !!me && me.permissions.includes(p), logout, refresh };
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}
