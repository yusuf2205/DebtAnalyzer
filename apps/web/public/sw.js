// Служебный скрипт приложения: запасная страница «нет связи», push-уведомления и «Поделиться» (Android).
// Данные, API и страницы НЕ кэшируются: финансовые цифры всегда берутся с сервера (старая копия опаснее, чем «нет связи»).
// Новая версия скрипта включается сама (skipWaiting + clients.claim) — обновление в фоне, без действий пользователя.
const CACHE = 'pf-offline-v2';
const SHARE = 'pf-share';   // файлы из «Поделиться» ждут здесь, пока страница «Загрузить договор» их не заберёт
const OFFLINE = '/offline.html';

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.add(OFFLINE)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== SHARE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// «Поделиться» → Procurement Finance: файлы (PDF, Word, фото) сохраняются и открывается «Загрузить договор»
async function receiveShare(request) {
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter((f) => f && typeof f === 'object' && f.size > 0);
    const cache = await caches.open(SHARE);
    for (const k of await cache.keys()) await cache.delete(k);
    let i = 0;
    for (const f of files.slice(0, 10)) {
      await cache.put(`/__share/${i++}`, new Response(f, { headers: { 'content-type': f.type || 'application/octet-stream', 'x-name': encodeURIComponent(f.name || `file-${i}`) } }));
    }
    return Response.redirect(`/upload?shared=${i}`, 303);
  } catch {
    return Response.redirect('/upload?shared=0', 303);
  }
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.origin === self.location.origin && url.pathname === '/share-target') { e.respondWith(receiveShare(e.request)); return; }
  if (e.request.mode === 'navigate') e.respondWith(fetch(e.request).catch(() => caches.match(OFFLINE)));
});

// Push: служебная записка на согласование, оплата, напоминание — приходит, даже когда сайт закрыт
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Procurement Finance', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Procurement Finance', {
    body: d.body || '', tag: d.tag, data: { url: d.url || '/dashboard' }, lang: 'ru',
    icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', renotify: !!d.tag,
  }));
});

// Нажатие на уведомление — открыть нужную страницу (в уже открытом окне, если оно есть)
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = new URL((e.notification.data && e.notification.data.url) || '/dashboard', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const own = wins.find((w) => new URL(w.url).origin === self.location.origin);
    if (own) { await own.focus(); if ('navigate' in own) return own.navigate(target).catch(() => self.clients.openWindow(target)); return; }
    return self.clients.openWindow(target);
  })());
});

// Браузер сменил ключи подписки — подписаться заново (страница при следующем открытии сообщит серверу)
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((ws) => ws.forEach((w) => w.postMessage({ type: 'pf-resubscribe' }))));
});
