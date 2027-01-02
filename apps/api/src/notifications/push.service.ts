import { Body, Controller, Delete, Get, HttpCode, Injectable, Logger, Post, Query } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import webpush from 'web-push';
import { z } from 'zod';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser } from '../auth/decorators';

const VAPID_KEY = 'vapid';
const KEEP = 100;             // сколько последних уведомлений хранить на сотрудника
const MAX_FAILURES = 5;       // подписка, на которую 5 раз подряд не удалось отправить, удаляется

/** Действие прямо из уведомления: «Согласовать» записку / «Подтвердить» платёж; «Отклонить…» открывает страницу (нужна причина). */
export interface PushAct { kind: 'memo' | 'payment'; id: string; rejectUrl?: string }
export interface PushMessage { title: string; body: string; url?: string | null; act?: PushAct }
const ACT_TTL_MS = 7 * 86400_000;

/** Текст сообщения бота → заголовок (первая строка) и текст (остальное, коротко). */
export function fromText(text: string): { title: string; body: string } {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const title = (lines[0] ?? 'Procurement Finance').slice(0, 120);
  const body = lines.slice(1).join('\n');
  return { title, body: body.length > 400 ? `${body.slice(0, 397)}…` : body };
}

/** Ссылка для уведомления: страница сайта из кнопок сообщения (не PDF по публичной ссылке) → путь на своём сайте. */
export function urlFromButtons(buttons: unknown): string | null {
  const urls = (Array.isArray(buttons) ? buttons.flat() : []).map((b) => (b && typeof b === 'object' && 'url' in b ? String((b as { url: unknown }).url) : '')).filter(Boolean);
  const base = loadConfig().APP_BASE_URL;
  for (const u of urls) {
    try {
      const x = new URL(u);
      if (base && x.origin !== new URL(base).origin) continue;
      if (x.pathname.startsWith('/api/')) continue;
      return x.pathname + x.search;
    } catch { /* не ссылка */ }
  }
  return null;
}

/**
 * Push-уведомления (Web Push, стандарт браузеров): Android-приложение и Chrome, Edge, Firefox на компьютере,
 * iPhone — если сайт добавлен на экран «Домой». Приходят, даже когда сайт закрыт.
 * Каждое уведомление ещё и сохраняется — колокольчик на сайте и приложение для компьютера показывают его сразу.
 * Ключи VAPID: из .env (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY) или создаются один раз и хранятся в базе.
 */
@Injectable()
export class PushService {
  private log = new Logger('Push');
  private keys: Promise<{ publicKey: string; privateKey: string }> | null = null;
  constructor(private prisma: PrismaService) {}

  vapid() {
    this.keys ??= (async () => {
      const c = loadConfig();
      if (c.VAPID_PUBLIC_KEY && c.VAPID_PRIVATE_KEY) return { publicKey: c.VAPID_PUBLIC_KEY, privateKey: c.VAPID_PRIVATE_KEY };
      const row = await this.prisma.appSetting.findUnique({ where: { key: VAPID_KEY } });
      const v = row?.value as { publicKey?: string; privateKey?: string } | undefined;
      if (v?.publicKey && v.privateKey) return { publicKey: v.publicKey, privateKey: v.privateKey };
      const k = webpush.generateVAPIDKeys();
      await this.prisma.appSetting.upsert({ where: { key: VAPID_KEY }, create: { key: VAPID_KEY, value: { publicKey: k.publicKey, privateKey: k.privateKey } }, update: {} });
      const saved = (await this.prisma.appSetting.findUnique({ where: { key: VAPID_KEY } }))!.value as { publicKey: string; privateKey: string };
      return saved;   // при одновременном первом запуске двух процессов оба берут сохранённую пару
    })().catch((e) => { this.keys = null; throw e; });
    return this.keys;
  }

  /** Уведомление сотруднику: в колокольчик на сайте и push на все его устройства. Ошибки не выбрасываются. */
  async notify(userId: string, m: PushMessage): Promise<number> {
    try {
      await this.prisma.userNotification.create({ data: { userId, title: m.title, body: m.body, url: m.url ?? null } });
      const old = await this.prisma.userNotification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, skip: KEEP, select: { id: true } });
      if (old.length) await this.prisma.userNotification.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
      return await this.push(userId, m);
    } catch (e) { this.log.warn(`уведомление → ${userId}: ${(e as Error).message}`); return 0; }
  }

  /** Только push (без колокольчика) на устройства сотрудника, кроме этого входа (exceptSession). */
  async pushOthers(userId: string, exceptSession: string, m: PushMessage): Promise<number> {
    try { return await this.push(userId, m, exceptSession); } catch (e) { this.log.warn(`push → ${userId}: ${(e as Error).message}`); return 0; }
  }

  /** Ключ подписи действий из уведомлений (производный от закрытого ключа VAPID — отдельно хранить не нужно). */
  private async actKey() { return createHmac('sha256', 'pf-push-act').update((await this.vapid()).privateKey).digest(); }

  /** Подписанный токен действия для одного сотрудника: кто, что, над чем и до какого времени. */
  async actToken(userId: string, act: PushAct): Promise<string> {
    const body = Buffer.from(JSON.stringify({ u: userId, k: act.kind, i: act.id, e: Date.now() + ACT_TTL_MS })).toString('base64url');
    return `${body}.${createHmac('sha256', await this.actKey()).update(body).digest('base64url')}`;
  }

  /** Проверка токена действия: подпись и срок. null — подделан или устарел. */
  async verifyAct(token: string): Promise<{ u: string; k: 'memo' | 'payment'; i: string } | null> {
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;
    const want = Buffer.from(createHmac('sha256', await this.actKey()).update(body).digest('base64url')), got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { u?: unknown; k?: unknown; i?: unknown; e?: unknown };
      if (typeof v.u !== 'string' || (v.k !== 'memo' && v.k !== 'payment') || typeof v.i !== 'string' || typeof v.e !== 'number' || v.e < Date.now()) return null;
      return { u: v.u, k: v.k, i: v.i };
    } catch { return null; }
  }

  private async push(userId: string, m: PushMessage, exceptSession?: string): Promise<number> {
    const subs = await this.prisma.pushSubscription.findMany({ where: { userId, ...(exceptSession ? { OR: [{ sessionId: null }, { sessionId: { not: exceptSession } }] } : {}) } });
    if (!subs.length) return 0;
    const k = await this.vapid();
    const subject = loadConfig().APP_BASE_URL ?? 'https://finance.toppro.uz';
    const act = m.act ? { token: await this.actToken(userId, m.act), approve: m.act.kind === 'memo' ? '✅ Согласовать' : '✅ Подтвердить', rejectUrl: m.act.rejectUrl ?? m.url ?? '/dashboard' } : undefined;
    const payload = JSON.stringify({ title: m.title, body: m.body, url: m.url ?? '/dashboard', tag: `pf-${Date.now()}`, ...(act ? { act } : {}) });
    let sent = 0;
    for (const s of subs) {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { vapidDetails: { subject, publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 24 * 3600, urgency: 'high', timeout: 10_000 });
        await this.prisma.pushSubscription.update({ where: { id: s.id }, data: { failures: 0, lastOkAt: new Date() } });
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        // 404/410 — подписка больше не существует (приложение удалено, разрешение отозвано)
        if (code === 404 || code === 410 || s.failures + 1 >= MAX_FAILURES) await this.prisma.pushSubscription.deleteMany({ where: { id: s.id } });
        else await this.prisma.pushSubscription.update({ where: { id: s.id }, data: { failures: { increment: 1 } } });
        this.log.warn(`push → ${userId}: ${code ?? ''} ${(e as Error).message}`);
      }
    }
    return sent;
  }
}

const subSchema = z.object({ endpoint: z.string().url().max(1000), keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(4).max(100) }) });

@Controller('push')
export class PushController {
  constructor(private prisma: PrismaService, private push: PushService) {}

  /** Открытый ключ для подписки браузера и сколько устройств уже подписано. */
  @Get('key')
  async key(@CurrentUser() u: AuthUser) {
    return { publicKey: (await this.push.vapid()).publicKey, devices: await this.prisma.pushSubscription.count({ where: { userId: u.id } }) };
  }

  @Post('subscribe')
  @HttpCode(204)
  async subscribe(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const { subscription, userAgent } = parse(z.object({ subscription: subSchema, userAgent: z.string().max(300).optional() }), body);
    const data = { userId: u.id, sessionId: u.sessionId, p256dh: subscription.keys.p256dh, auth: subscription.keys.auth, userAgent: userAgent ?? null, failures: 0 };
    // то же устройство у другого сотрудника (вход под другим именем) — подписка переходит к вошедшему
    await this.prisma.pushSubscription.upsert({ where: { endpoint: subscription.endpoint }, create: { endpoint: subscription.endpoint, ...data }, update: data });
  }

  @Delete('subscribe')
  @HttpCode(204)
  async unsubscribe(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const { endpoint } = parse(z.object({ endpoint: z.string().max(1000) }), body);
    await this.prisma.pushSubscription.deleteMany({ where: { endpoint, userId: u.id } });
  }

  /** Проверка: уведомление себе на все подписанные устройства. */
  @Post('test')
  async test(@CurrentUser() u: AuthUser) {
    const sent = await this.push.notify(u.id, { title: '🔔 Уведомления включены', body: 'Так будут приходить служебные записки на согласование, оплаты и напоминания.', url: '/dashboard' });
    return { sent };
  }

  /** Колокольчик: последние уведомления и сколько непрочитанных; after — только новее этого id (для всплывающих на компьютере). */
  @Get('notifications')
  async list(@CurrentUser() u: AuthUser, @Query('after') after?: string) {
    const items = await this.prisma.userNotification.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'desc' }, take: 30 });
    const unread = await this.prisma.userNotification.count({ where: { userId: u.id, readAt: null } });
    let fresh: typeof items = [];
    if (after) { const i = items.findIndex((n) => n.id === after); fresh = i < 0 ? [] : items.slice(0, i); }
    return { items, unread, fresh, last: items[0]?.id ?? null };
  }

  @Post('notifications/read')
  @HttpCode(204)
  async read(@CurrentUser() u: AuthUser) {
    await this.prisma.userNotification.updateMany({ where: { userId: u.id, readAt: null }, data: { readAt: new Date() } });
  }
}
