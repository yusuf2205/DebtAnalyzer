import { Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, UnauthorizedException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { DEFAULT_WEEK_BOUNDS, ROLE_LABELS, fuzzyFilter, validateBounds, weekOfDate, type WeekBounds } from '@pf/shared';
import { AuthService } from '../auth/auth.service';
import { ClientIp, CurrentUser, Public, RequirePermission } from '../auth/decorators';
import { assertContractVisible, scoped, seesAllContracts } from '../common/contract-scope';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { DriveDocsService } from '../system/drive-docs.service';
import { nextWeek, tashkentToday, weekLabel } from './doc-bot.service';
import { MemosService } from './memos.service';
import { AccessService } from './access.service';
import { DocBotService } from './doc-bot.service';
import { AuditService } from '../audit/audit.service';

/**
 * Подпись initData мини-приложения Telegram (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app):
 * secret = HMAC-SHA256(ключ «WebAppData», токен бота); hash = HMAC-SHA256(secret, строки «ключ=значение» по алфавиту через \n).
 * Возвращает id пользователя Telegram или null (подпись неверна / данные старше maxAgeSec).
 */
export function verifyInitData(initData: string, botToken: string, maxAgeSec = 24 * 3600, now = Date.now()): { id: string; username: string | null } | null {
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  p.delete('hash');
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = createHmac('sha256', secret).update(check).digest();
  if (!timingSafeEqual(calc, Buffer.from(hash, 'hex'))) return null;
  const at = Number(p.get('auth_date'));
  if (!at || now / 1000 - at > maxAgeSec) return null;
  try {
    const u = JSON.parse(p.get('user') ?? 'null') as { id?: number; username?: string } | null;
    return u?.id ? { id: String(u.id), username: u.username ?? null } : null;
  } catch { return null; }
}

/**
 * Мини-приложение Telegram (страница /tg): вход по подписи Telegram (без пароля — по привязке бота), сводка, поиск, долги,
 * план недели, мои записки, папки поставщиков в Google Drive, «Исполнитель». Записки создаются обычным POST /api/memos.
 */
@Controller('tg')
export class TgAppController {
  constructor(private prisma: PrismaService, private auth: AuthService, private memos: MemosService, private drive: DriveDocsService,
    private access: AccessService, private bot: DocBotService, private audit: AuditService) {}

  /** Подпись Telegram из тела запроса → пользователь Telegram (или 401). */
  private tgFrom(body: unknown) {
    const { initData } = parse(z.object({ initData: z.string().min(10).max(4096) }).passthrough(), body);
    const token = loadConfig().DOC_BOT_TOKEN;
    if (!token) throw new UnauthorizedException('Бот не настроен');
    const tg = verifyInitData(initData, token);
    if (!tg) throw new UnauthorizedException('Откройте приложение из Telegram-бота');
    return tg;
  }

  private session(r: Awaited<ReturnType<AuthService['loginTelegram']>>) {
    const u = r.user;
    return { token: r.token, expiresAt: r.expiresAt, user: { id: u.id, email: u.email, name: u.name, role: u.role, customRole: u.customRole, permissions: u.permissions, mustChangePassword: u.mustChangePassword, csrfToken: u.csrfToken } };
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('auth')
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() req: Request, @ClientIp() ip: string | null) {
    const tg = this.tgFrom(body);
    const link = await this.prisma.telegramLink.findUnique({ where: { telegramUserId: BigInt(tg.id) } });
    if (!link) throw new ForbiddenException({ message: 'Этот Telegram ещё не подключён: войдите своей почтой и паролем сайта или подайте заявку на доступ.', code: 'NOT_LINKED', request: await this.access.lastRequest(tg.id) });
    return this.session(await this.auth.loginTelegram(link.userId, tg.id, ip, req.headers['user-agent'] ?? null));
  }

  /**
   * «У меня уже есть доступ»: почта и пароль сайта прямо в мини-приложении (не в чате — пароль не остаётся в переписке).
   * Те же правила, что при входе на сайт (блокировка после неудачных попыток, журнал). Успех — Telegram подключён и вход выполнен.
   */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('link')
  @HttpCode(200)
  async linkByPassword(@Body() body: unknown, @Req() req: Request, @ClientIp() ip: string | null) {
    const tg = this.tgFrom(body);
    const d = parse(z.object({ email: z.string().trim().min(3).max(200), password: z.string().min(1).max(200) }).passthrough(), body);
    if (await this.prisma.telegramLink.findUnique({ where: { telegramUserId: BigInt(tg.id) } })) throw new ConflictException('Этот Telegram уже подключён — откройте приложение заново');
    const user = await this.auth.verifyCredentials(d.email, d.password, ip);
    await this.prisma.telegramLink.create({ data: { telegramUserId: BigInt(tg.id), chatId: BigInt(tg.id), userId: user.id, username: tg.username } });
    await this.prisma.accessRequest.updateMany({ where: { telegramUserId: BigInt(tg.id), status: 'PENDING' }, data: { status: 'CANCELLED', decidedAt: new Date() } });
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'telegram.link', entity: 'TelegramLink', entityId: tg.id, meta: { username: tg.username, via: 'mini-app-password' }, ip });
    return this.session(await this.auth.loginTelegram(user.id, tg.id, ip, req.headers['user-agent'] ?? null));
  }

  /** «Я новый сотрудник»: заявка на доступ (ФИО, почта, телефон, отдел) → администраторам в бот с кнопками ролей. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('register')
  @HttpCode(200)
  async register(@Body() body: unknown) {
    const tg = this.tgFrom(body);
    const { request: r } = await this.access.register(tg, body);
    const notified = await this.bot.notifyAccessRequest(r).catch(() => 0);
    return { request: await this.access.lastRequest(tg.id), notified };
  }

  // ───────── Заявки на доступ (право «Управление пользователями») ─────────

  @Get('access-requests')
  @RequirePermission('users.manage')
  async accessRequests(@CurrentUser() u: AuthUser) {
    const items = await this.access.pending();
    return {
      roles: await this.access.roleChoices(u),
      items: items.map((r) => ({ id: r.id, name: r.name, email: r.email, phone: r.phone, note: r.note, username: r.username, createdAt: r.createdAt })),
    };
  }

  @Post('access-requests/:id/approve')
  @RequirePermission('users.manage')
  async approveAccess(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { role } = parse(z.object({ role: z.string().min(1).max(60) }), body);
    const res = await this.access.approve(u, id, role, ip);
    await this.bot.notifyApplicant(res.request.chatId, { roleLabel: res.roleLabel });
    return { userId: res.user.id, role: res.roleLabel };
  }

  @Post('access-requests/:id/reject')
  @RequirePermission('users.manage')
  async rejectAccess(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { reason } = parse(z.object({ reason: z.string().trim().max(300).optional() }), body ?? {});
    const r = await this.access.reject(u, id, reason ?? null, ip);
    await this.bot.notifyApplicant(r.chatId, null, reason);
    return { ok: true };
  }

  // ───────── Мой вход на сайт ─────────

  /** Почта (логин сайта) и задан ли пароль для сайта. */
  @Get('me')
  async me(@CurrentUser() u: AuthUser) {
    const x = await this.prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { email: true, sitePasswordSet: true } });
    return { email: x.email, sitePasswordSet: x.sitePasswordSet };
  }

  /** Пароль для сайта — один раз, для сотрудника, зарегистрированного через Telegram. */
  @Post('site-password')
  @HttpCode(200)
  async sitePassword(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { password } = parse(z.object({ password: z.string().min(1).max(200) }), body);
    await this.auth.setFirstSitePassword(u, password, ip);
    return { ok: true };
  }

  private async bounds(): Promise<WeekBounds> {
    const raw = (await this.prisma.appSetting.findUnique({ where: { key: 'weekBounds' } }))?.value as WeekBounds | undefined;
    return raw && !validateBounds(raw) ? raw : DEFAULT_WEEK_BOUNDS;
  }

  /** Главный экран: долг по валютам, план этой недели, последние записки, запомненный «Исполнитель». */
  @Get('home')
  async home(@CurrentUser() u: AuthUser) {
    const can = (p: string) => u.permissions.includes(p as never);
    const out: Record<string, unknown> = { name: u.name, role: u.customRole?.name ?? ROLE_LABELS[u.role] ?? u.role, appUrl: this.memos.appUrl('/dashboard'), inbox: await this.inbox(u) };
    if (can('contracts.view')) {
      const list = (await this.memos.botSearch(null, u)).filter((c) => Number(c.debt) > 0);
      const by = new Map<string, number>();
      for (const c of list) by.set(c.currency, (by.get(c.currency) ?? 0) + Number(c.debt));
      out.debt = { contracts: list.length, suppliers: new Set(list.map((c) => c.supplier.id)).size, totals: [...by].map(([currency, v]) => ({ currency, amount: v.toFixed(2) })) };
    }
    if (can('plans.view')) out.week = await this.weekData(false, u);
    if (can('payments.view')) out.memos = (await this.memos.botMyMemos(u.id, 3)).map((m) => ({ ...m, memoDate: m.memoDate.toISOString().slice(0, 10) }));
    out.executor = (await this.memos.executorChoices(u.id)).remembered;
    return out;
  }

  /**
   * «Ждут вас»: счётчики по роли — только разделы, на которые у пользователя есть право. Финансист видит заявки и платежи
   * на согласование и курсы ЦБ на подтверждение; администратор — состояние системы и пользователей; кто видит изменения
   * из Google Таблицы — непросмотренные изменения. Свои заявки и платежи согласовать нельзя, поэтому они не считаются.
   */
  private async inbox(u: AuthUser) {
    const can = (p: string) => u.permissions.includes(p as never);
    const notMine = u.role === 'SUPER_ADMIN' ? {} : { createdById: { not: u.id } };
    const [requests, payments, fx, recon, changes, users, access] = await Promise.all([
      can('payments.approve') ? this.prisma.paymentRequest.count({ where: { status: 'REQUESTED', ...notMine } }) : null,
      can('payments.approve') ? this.prisma.payment.count({ where: { status: 'PENDING', ...notMine } }) : null,
      can('fx.manage') ? this.prisma.fxRate.groupBy({ by: ['currency'], where: { status: 'PENDING_CONFIRMATION' } }).then((g) => g.length) : null,   // валют со свежим курсом на подтверждение
      can('reconciliation.view') ? this.prisma.reconciliationTask.count({ where: { status: { in: ['PENDING', 'MATCHED'] } } }) : null,
      can('sheets.changes') ? this.prisma.sheetChange.count({ where: { seenAt: null } }) : null,
      can('users.view') ? this.prisma.user.count({ where: { isActive: true } }) : null,
      can('users.manage') ? this.prisma.accessRequest.count({ where: { status: 'PENDING' } }) : null,
    ]);
    return { requests, payments, fx, recon, changes, users, access };
  }

  private async weekData(next: boolean, u: AuthUser) {
    const b = await this.bounds();
    let w = weekOfDate(tashkentToday(), b);
    if (next) w = nextWeek(w);
    const plans = await this.memos.botWeek(w.year, w.month, w.week, u);
    const by = new Map<string, number>();
    for (const p of plans) by.set(p.currency, (by.get(p.currency) ?? 0) + Number(p.amount));
    return { label: weekLabel(w, b), count: plans.length, totals: [...by].map(([currency, v]) => ({ currency, amount: v.toFixed(2) })), items: plans };
  }

  @Get('week')
  @RequirePermission('plans.view')
  week(@Query('next') next?: string, @CurrentUser() u?: AuthUser) { return this.weekData(next === '1', u!); }

  /** Поиск «как угодно» (Шариф стил = Sharif Steel = Ырфкша Ыеууд): сначала договоры с долгом. */
  @Get('search')
  @RequirePermission('contracts.view')
  async search(@CurrentUser() u: AuthUser, @Query('q') q = '') {
    const t = q.trim().slice(0, 100);
    if (t.length < 2) return { total: 0, items: [] };
    const all = (await this.memos.botSearch(t, u)).sort((a, b) => Number(Number(b.debt) > 0) - Number(Number(a.debt) > 0));
    return { total: all.length, items: all.slice(0, 40).map((c) => ({ ...c, contractDate: c.contractDate?.toISOString().slice(0, 10) ?? null })) };
  }

  /** Долги по поставщикам (с поиском). */
  @Get('debt')
  @RequirePermission('contracts.view')
  async debt(@CurrentUser() u: AuthUser, @Query('q') q = '') {
    const list = (await this.memos.botSearch(q.trim().length >= 2 ? q.trim().slice(0, 100) : null, u)).filter((c) => Number(c.debt) > 0);
    const sups = new Map<string, { id: string; name: string; contracts: number; totals: Map<string, number> }>();
    const all = new Map<string, number>();
    for (const c of list) {
      const s = sups.get(c.supplier.id) ?? { id: c.supplier.id, name: c.supplier.name, contracts: 0, totals: new Map() };
      s.contracts++; s.totals.set(c.currency, (s.totals.get(c.currency) ?? 0) + Number(c.debt)); sups.set(c.supplier.id, s);
      all.set(c.currency, (all.get(c.currency) ?? 0) + Number(c.debt));
    }
    const fmt = (m: Map<string, number>) => [...m].map(([currency, v]) => ({ currency, amount: v.toFixed(2) }));
    const rows = [...sups.values()].sort((a, b) => b.contracts - a.contracts).slice(0, 100).map((s) => ({ id: s.id, name: s.name, contracts: s.contracts, totals: fmt(s.totals) }));
    return { contracts: list.length, totals: fmt(all), suppliers: rows };
  }

  @Get('memos')
  @RequirePermission('payments.view')
  async myMemos(@CurrentUser() u: AuthUser) {
    return { items: (await this.memos.botMyMemos(u.id, 30)).map((m) => ({ ...m, memoDate: m.memoDate.toISOString().slice(0, 10) })) };
  }

  /** Папки поставщиков в Google Drive («Procurement Finance — договоры / Поставщик»): открываются прямо из Telegram. */
  @Get('folders')
  @RequirePermission('contracts.view')
  async folders(@CurrentUser() u: AuthUser, @Query('q') q = '') {
    const f = await this.drive.folders();
    let ids = [...f.bySupplier.keys()];
    // Кто видит только свои договоры — папки только поставщиков своих договоров
    if (!seesAllContracts(u)) ids = [...new Set((await this.prisma.contract.findMany({ where: scoped(u, { supplierId: { in: ids } }), select: { supplierId: true } })).map((c) => c.supplierId))];
    const sups = await this.prisma.supplier.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, taxId: true, aliases: { select: { alias: true } }, _count: { select: { contracts: true } } } });
    let rows = sups.map((s) => ({ id: s.id, name: s.name, taxId: s.taxId, contracts: s._count.contracts, url: f.bySupplier.get(s.id)!, aliases: s.aliases.map((a) => a.alias) }));
    rows = q.trim() ? fuzzyFilter(rows, q.trim().slice(0, 100), (r) => [r.name, r.taxId, ...r.aliases], { sort: true }) : rows.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    return { root: f.root, connected: await this.drive.connected(), items: rows.map(({ aliases: _a, ...r }) => r) };
  }

  /** Папка поставщика договора (для карточки договора). */
  @Get('folder')
  @RequirePermission('contracts.view')
  async folder(@Query('supplierId') supplierId = '') {
    return { url: (await this.drive.folders()).bySupplier.get(supplierId) ?? null };
  }

  /** Срок оплаты после записки: эта/следующая/через неделю или дата → план (календарь и колонка недели в Google Таблице). */
  @Get('plan-weeks')
  @RequirePermission('plans.manage')
  async planWeeks() {
    const b = await this.bounds();
    const w0 = weekOfDate(tashkentToday(), b), w1 = nextWeek(w0), w2 = nextWeek(w1);
    return { weeks: [w0, w1, w2].map((w) => ({ ...w, label: weekLabel(w, b) })) };
  }

  @Post('plan')
  @RequirePermission('plans.manage')
  async plan(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const d = parse(z.object({ contractId: z.string().uuid(), amount: z.string().regex(/^\d+(\.\d{1,2})?$/), note: z.string().trim().max(200).default(''),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), week: z.object({ year: z.number().int(), month: z.number().int().min(1).max(12), week: z.number().int().min(1).max(4) }).optional() })
      .refine((x) => !!x.date !== !!x.week, 'Укажите неделю или дату'), body);
    const b = await this.bounds();
    const w = d.week ?? weekOfDate(d.date!, b);
    await assertContractVisible(this.prisma, u, d.contractId);
    await this.memos.planPayment(d.contractId, w, d.amount, d.note, u.id, u.email);
    return { label: weekLabel(w, b) };
  }

  @Get('executor')
  @RequirePermission('payments.create')
  async executor(@CurrentUser() u: AuthUser) {
    const ch = await this.memos.executorChoices(u.id);
    return { current: ch.remembered, choices: ch.list };
  }

  @Put('executor')
  @RequirePermission('payments.create')
  async setExecutor(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(100) }), body);
    await this.memos.rememberExecutor(u.id, name);
    return { current: name };
  }
}
