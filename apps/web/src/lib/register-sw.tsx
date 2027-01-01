'use client';
import { useEffect } from 'react';

/** Регистрирует служебный скрипт (запасная страница «нет связи», push, «Поделиться»; данные не кэшируются). Ошибки регистрации не мешают работе. */
export function RegisterSW() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {});
  }, []);
  return null;
}
