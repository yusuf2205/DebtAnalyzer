// Служебный скрипт приложения: просмотр без интернета, push-уведомления и «Поделиться» (Android).
// Без интернета: страницы и данные, открытые раньше на этом устройстве, показываются из сохранённой копии (с пометкой —
// сайт показывает плашку «нет интернета, данные от …»). При связи всё всегда берётся с сервера (сначала сеть, копия — запасная).
// При выходе сохранённое удаляется. Новая версия скрипта включается сама (skipWaiting + clients.claim).
const CACHE = 'pf-offline-v2';
const SHARE = 'pf-share';   // файлы из «Поделиться» ждут здесь, пока страница «Загрузить договор» их не заберёт
const DATA = 'pf-data';     // ответы API (JSON) для просмотра без интернета
const PAGES = 'pf-pages';   // страницы сайта
const STATIC = 'pf-static'; // файлы сборки (не меняются: в имени — отпечаток содержимого)
const KEEP = [CACHE, SHARE, DATA, PAGES, STATIC];
const OFFLINE = '/offline.html';
// Не сохраняются: поток событий, устройства и уведомления, вход, файлы (большие и не нужны для просмотра)
const NO_SAVE = /^\/api\/(sheet-sync\/stream|devices|push|auth\/(login|logout|tour|change-password)|health)|\/(download|file|pdf|export|xlsx)(\/|$|\?)|\.(pdf|xlsx|docx)$/i;

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.add(OFFLINE)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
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

async function trim(name, max) {
  const c = await caches.open(name);
  const keys = await c.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - max))) await c.delete(k);
}

/** Сначала сеть; нет связи — сохранённая копия с пометкой x-pf-offline (и временем сохранения). */
async function networkFirst(request, name, max, fallback) {
  try {
    const res = await fetch(request);
    const type = res.headers.get('content-type') || '';
    if (res.ok && res.status === 200 && (name !== DATA || type.includes('json'))) {
      const body = await res.clone().blob();
      const h = new Headers(res.headers); h.set('x-pf-saved-at', new Date().toISOString());
      caches.open(name).then((c) => c.put(request, new Response(body, { status: 200, headers: h }))).then(() => trim(name, max)).catch(() => {});
    }
    return res;
  } catch (err) {
    const hit = await caches.match(request, { cacheName: name });
    if (hit) {
      const h = new Headers(hit.headers); h.set('x-pf-offline', '1');
      return new Response(await hit.blob(), { status: 200, headers: h });
    }
    if (fallback) { const f = await caches.match(fallback); if (f) return f; }
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.method === 'POST' && url.pathname === '/share-target') { e.respondWith(receiveShare(req)); return; }
  if (req.method !== 'GET' || req.headers.get('authorization')) return;   // мини-приложение Telegram — без сохранения
  if (url.pathname.startsWith('/api/')) {
    if (NO_SAVE.test(url.pathname) || req.headers.get('accept') === 'text/event-stream') return;
    e.respondWith(networkFirst(req, DATA, 400));
    return;
  }
  if (url.pathname.startsWith('/_next/static/')) {
    e.respondWith(caches.open(STATIC).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone()).then(() => trim(STATIC, 600)).catch(() => {});
      return res;
    }));
    return;
  }
  if (req.mode === 'navigate') e.respondWith(networkFirst(req, PAGES, 80, OFFLINE));
});

// Выход с сайта — сохранённые данные удаляются (страница сама чистит хранилище; это — на случай старой вкладки)
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'pf-logout') e.waitUntil(Promise.all([caches.delete(DATA), caches.delete(PAGES)]));
});

// Push: служебная записка на согласование, оплата, напоминание — приходит, даже когда сайт закрыт
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Procurement Finance', body: e.data ? e.data.text() : '' }; }
  // Записка на согласование / платёж на подтверждение — кнопки прямо в уведомлении (Android, Windows; iPhone кнопок не показывает)
  const act = d.act && d.act.token ? d.act : null;
  e.waitUntil(self.registration.showNotification(d.title || 'Procurement Finance', {
    body: d.body || '', tag: d.tag, data: { url: d.url || '/dashboard', act }, lang: 'ru',
    icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', renotify: !!d.tag,
    ...(act ? { actions: [{ action: 'approve', title: act.approve || '✅ Согласовать' }, { action: 'reject', title: '✖ Отклонить…' }] } : {}),
  }));
});

async function openPage(url) {
  const target = new URL(url || '/dashboard', self.location.origin).href;
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const own = wins.find((w) => new URL(w.url).origin === self.location.origin);
  if (own) { await own.focus(); if ('navigate' in own) return own.navigate(target).catch(() => self.clients.openWindow(target)); return; }
  return self.clients.openWindow(target);
}

// «✅ Согласовать» / «✅ Подтвердить» — решение без открытия приложения; итог — новым уведомлением
async function runAction(data) {
  let r = { ok: false, title: 'Не выполнено', message: 'Нет связи с сервером — откройте приложение.' };
  try {
    const res = await fetch('/api/push/act', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: data.act.token }) });
    if (res.ok) r = await res.json();
  } catch { /* нет сети */ }
  await self.registration.showNotification(r.title || (r.ok ? '✅ Готово' : 'Не выполнено'), {
    body: r.message || '', tag: `pf-act-${Date.now()}`, lang: 'ru', icon: '/icons/icon-192.png', badge: '/icons/badge-96.png',
    data: { url: data.url || '/dashboard' },
  });
}

// Нажатие на уведомление — открыть нужную страницу (в уже открытом окне, если оно есть)
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  if (e.action === 'approve' && data.act) { e.waitUntil(runAction(data)); return; }
  if (e.action === 'reject' && data.act) { e.waitUntil(openPage(data.act.rejectUrl || data.url)); return; }
  e.waitUntil(openPage(data.url));
});

// Браузер сменил ключи подписки — подписаться заново (страница при следующем открытии сообщит серверу)
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((ws) => ws.forEach((w) => w.postMessage({ type: 'pf-resubscribe' }))));
});
