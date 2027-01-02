'use client';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Icon } from './icons';
import { onLiveVersion } from './live';
import { useSession } from './session';

/**
 * Колокольчик: личные уведомления сотрудника (записка на согласование, оплата, напоминание) и включение push на этом устройстве.
 * Push (Android-приложение, Chrome/Edge/Firefox, iPhone с сайтом на экране «Домой») приходит, даже когда сайт закрыт.
 * Где push нет (приложение для Windows/Linux) — всплывающее уведомление, пока приложение открыто или свёрнуто.
 * Новые уведомления видны сразу, без перезагрузки: поток событий сервера сообщает о каждом новом.
 */
type Note = { id: string; title: string; body: string; url: string | null; createdAt: string; readAt: string | null };
type PushState = 'unsupported' | 'ios' | 'default' | 'denied' | 'on' | 'local';

const b64ToBytes = (s: string) => {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) && !(window.matchMedia('(display-mode: standalone)').matches);
const ago = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return 'только что';
  if (m < 60) return `${m} мин назад`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} ч назад`;
  return new Date(iso).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
};

/** Подписать это устройство на push (если браузер умеет); иначе — всплывающие уведомления, пока приложение открыто. */
async function subscribe(): Promise<'on' | 'local'> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return 'local';
  try {
    const reg = await Promise.race([navigator.serviceWorker.ready, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('sw')), 5000))]);
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await api<{ publicKey: string }>('GET', '/push/key');
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
    }
    await api('POST', '/push/subscribe', { subscription: sub.toJSON(), userAgent: navigator.userAgent.slice(0, 300) });
    return 'on';
  } catch { return 'local'; }   // приложение для компьютера (Electron) и браузеры без службы push
}

export function NotificationBell({ compact = false }: { compact?: boolean }) {
  const { me } = useSession();
  const router = useRouter();
  const [items, setItems] = useState<Note[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [push, setPush] = useState<PushState>('default');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const last = useRef<string | null>(null);
  const pushRef = useRef<PushState>('default');
  pushRef.current = push;
  const boxRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: Note[]; unread: number; fresh: Note[]; last: string | null }>('GET', `/push/notifications${last.current ? `?after=${last.current}` : ''}`);
      setItems(r.items); setUnread(r.unread);
      // Без push (компьютер): новое уведомление — всплывающим окном системы, если приложение свёрнуто или не в фокусе
      if (last.current && r.fresh.length && pushRef.current === 'local' && typeof Notification !== 'undefined' && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) {
        for (const n of r.fresh.slice(0, 3).reverse()) {
          const w = new Notification(n.title, { body: n.body, icon: '/icons/icon-192.png', tag: n.id, lang: 'ru' });
          w.onclick = () => { window.focus(); if (n.url) router.push(n.url); w.close(); };
        }
      }
      last.current = r.last;
    } catch { /* нет связи — следующая версия данных повторит */ }
  }, [router]);

  useEffect(() => {
    load();
    const off = onLiveVersion(() => { load(); });
    const t = setInterval(load, 120_000);   // страховка, если поток событий недоступен
    return () => { off(); clearInterval(t); };
  }, [load]);

  // Состояние push на этом устройстве; уже разрешено — подписка обновляется (сервер знает, кто сейчас вошёл)
  useEffect(() => {
    if (typeof Notification === 'undefined') { setPush(isIos() ? 'ios' : 'unsupported'); return; }
    if (Notification.permission === 'denied') { setPush('denied'); return; }
    if (Notification.permission === 'granted') subscribe().then(setPush);
    const onMsg = (e: MessageEvent) => { if (e.data?.type === 'pf-resubscribe') subscribe().then(setPush); };
    navigator.serviceWorker?.addEventListener('message', onMsg);
    return () => navigator.serviceWorker?.removeEventListener('message', onMsg);
  }, []);

  // Открыли список — всё прочитано; закрывается по Esc и щелчку мимо
  useEffect(() => {
    if (!open) return;
    // разрешение могли поменять в настройках браузера, пока страница была открыта
    if (typeof Notification !== 'undefined') {
      if (Notification.permission === 'granted' && (pushRef.current === 'default' || pushRef.current === 'denied')) subscribe().then(setPush);
      else if (Notification.permission === 'denied') setPush('denied');
    }
    if (unread) api('POST', '/push/notifications/read').then(() => setUnread(0)).catch(() => {});
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const onDown = (e: PointerEvent) => { if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', onDown); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const enable = async () => {
    setBusy(true); setMsg('');
    try {
      const p = await Notification.requestPermission();
      if (p !== 'granted') { setPush(p === 'denied' ? 'denied' : 'default'); return; }
      const s = await subscribe();
      setPush(s);
      await api('POST', '/push/test');
      setMsg(s === 'on' ? 'Готово: уведомления будут приходить на это устройство, даже когда сайт закрыт.' : 'Готово: уведомления будут всплывать, пока приложение открыто (можно свернуть).');
      load();
    } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div ref={boxRef} className="relative" data-tour="bell">
      <button type="button" className="btn relative" style={compact ? { padding: '7px 10px' } : { padding: '9px 11px' }} onClick={() => setOpen((o) => !o)}
        aria-label={unread ? `Уведомления: новых ${unread}` : 'Уведомления'} aria-expanded={open} aria-haspopup="dialog">
        <Icon name="bell" size={compact ? 20 : 18} />
        {unread > 0 && <span className="bell-dot" aria-hidden="true">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <div className="bell-panel" role="dialog" aria-label="Уведомления">
          <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-2"><b>Уведомления</b>
            {push === 'on' && <span className="badge b-ok text-xs">push включены</span>}
            {push === 'local' && <span className="badge b-ok text-xs">всплывающие включены</span>}
          </div>
          {(push === 'default' || push === 'unsupported') && typeof Notification !== 'undefined' && (
            <div className="bell-cta">
              <p className="text-sm">Получайте записки на согласование, оплаты и напоминания сразу — даже когда сайт закрыт.</p>
              <button type="button" className="btn btn-primary w-full justify-center mt-2" disabled={busy} onClick={enable}>{busy ? 'Включаем…' : '🔔 Включить уведомления на этом устройстве'}</button>
            </div>)}
          {push === 'denied' && <p className="bell-cta text-sm">Уведомления запрещены в настройках браузера или телефона. Разрешите их для finance.toppro.uz (значок замка в адресной строке или «Настройки» → «Приложения» → Procurement Finance → «Уведомления»), затем обновите страницу.</p>}
          {push === 'ios' && <p className="bell-cta text-sm">На iPhone уведомления работают, если сайт добавлен на экран «Домой»: Safari → «Поделиться» → «На экран „Домой“», затем откройте его оттуда.</p>}
          {msg && <p className="px-3 pb-2 text-sm" role="status">{msg}</p>}
          <div className="bell-list">
            {!items.length && <p className="muted text-sm px-3 py-6 text-center">Пока уведомлений нет</p>}
            {items.map((n) => (
              <button key={n.id} type="button" className={`bell-item${n.readAt ? '' : ' bell-new'}`} onClick={() => { setOpen(false); if (n.url) router.push(n.url); }}>
                <span className="block font-semibold text-sm">{n.title}</span>
                {n.body && <span className="block text-xs muted whitespace-pre-line bell-body">{n.body}</span>}
                <span className="block text-xs muted mt-0.5">{ago(n.createdAt)}</span>
              </button>))}
          </div>
          {me?.role === 'SUPER_ADMIN' && (
            <div className="px-3 py-2 border-t text-xs muted" style={{ borderColor: 'var(--border)' }}>
              Каждое утро в 8:00 — сводка (по будням) и напоминания о сроке оплаты за 3 дня и в день оплаты.{' '}
              <button type="button" className="underline" disabled={busy} onClick={async () => {
                setBusy(true); setMsg('');
                try { await api('POST', '/push/morning'); setMsg('Сводка отправлена — она уже в списке.'); load(); } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
              }}>☀️ Прислать сейчас</button>
            </div>)}
        </div>)}
    </div>
  );
}
