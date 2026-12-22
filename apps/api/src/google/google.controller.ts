import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UnprocessableEntityException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, Public, RequirePermission } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { encryptSecret, GoogleClient, scopeCanDrive } from './google-client.service';
import { GoogleSyncService } from './google-sync.service';
import { DriveBackupService } from '../system/drive-backup.service';
import { DriveDocsService } from '../system/drive-docs.service';

const STATE_COOKIE = 'pf_oauth_state';
/**
 * Начатые подключения Google: state → кто начал. Возврат от Google не зависит от cookie входа
 * (вход в Google часто завершается в другом окне/профиле браузера, где сессии нет). state — 24 случайных байта,
 * действует 10 минут и только один раз.
 */
const PENDING = new Map<string, { userId: string; email: string; exp: number }>();
const STATE_TTL = 10 * 60_000;
const sourceView = (s: any, batchStatus?: string | null) => ({
  id: s.id, name: s.name, url: s.url, mode: s.mode, sheetName: s.sheetName, planYear: s.planYear, autoSync: s.autoSync, intervalMinutes: s.intervalMinutes, liveSync: s.liveSync, writeBack: s.writeBack, writePaid: s.writePaid, lastPush: s.lastPush, hasHook: !!s.hookTokenHash,
  lastSyncAt: s.lastSyncAt, nextSyncAt: s.nextSyncAt, lastStatus: s.lastStatus, lastError: s.lastError, lastBatchId: s.lastBatchId, lastBatchStatus: batchStatus ?? null,
  lastChanges: s.lastChanges, syncing: !!s.syncStartedAt && s.syncStartedAt > new Date(Date.now() - 15 * 60_000), createdAt: s.createdAt,
});

@Controller('google')
export class GoogleController {
  constructor(private prisma: PrismaService, private audit: AuditService, private client: GoogleClient, private sync: GoogleSyncService, private backup: DriveBackupService, private docs: DriveDocsService) {}

  @Get('status')
  @RequirePermission('import.view')
  async status(@CurrentUser() u: AuthUser) {
    const cfg = loadConfig();
    const c = await this.prisma.googleCredential.findUnique({ where: { userId: u.id }, select: { email: true, createdAt: true, canWrite: true, scope: true } });
    const connection = c ? { email: c.email, createdAt: c.createdAt, canWrite: c.canWrite, canDrive: scopeCanDrive(c.scope) } : null;
    // Папки в Google Drive (копии договоров и резервные копии) — только тем, кто управляет интеграциями
    let drive = null;
    if (u.permissions.includes('integrations.manage')) {
      const [docs, b, cred] = await Promise.all([this.docs.overview(), this.backup.state(), this.backup.credential()]);
      drive = { available: !!cred, email: cred?.email ?? null, docs, backup: { enabled: b.enabled, folderUrl: b.folderId ? DriveDocsService.folderUrl(b.folderId) : null, lastAt: b.lastAt ?? null, lastOk: b.lastOk ?? null } };
    }
    return { oauthConfigured: cfg.google.oauthConfigured, connection, redirectUri: cfg.GOOGLE_REDIRECT_URI ?? null, drive };
  }

  /**
   * «Включить запись в таблицу» одной кнопкой: источник переводится на подключённый аккаунт (если был по публичной ссылке),
   * включаются живая синхронизация и запись. Проверки — те же, что у отдельных шагов.
   */
  @Post('sources/:id/enable-write')
  @RequirePermission('integrations.manage')
  @HttpCode(200)
  async enableWrite(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    const s = await this.prisma.googleSource.findUnique({ where: { id }, include: { credential: { select: { canWrite: true } } } });
    if (!s) throw new NotFoundException('Источник не найден');
    const cred = await this.prisma.googleCredential.findUnique({ where: { userId: u.id } });
    if (!cred?.canWrite) throw new UnprocessableEntityException('Сначала подключите Google-аккаунт с разрешением на запись (кнопка «Подключить Google» выше)');
    if (s.mode !== 'OAUTH' || !s.credential?.canWrite) await this.useAccount(u, id, ip);
    return this.update(u, id, { liveSync: true, writeBack: true }, ip);
  }

  // ---- OAuth (закрытые таблицы) ----
  @Get('oauth/start')
  @RequirePermission('integrations.manage')
  start(@Res({ passthrough: true }) res: Response, @CurrentUser() u: AuthUser, @Query('write') write?: string) {
    const now = Date.now();
    for (const [k, v] of PENDING) if (v.exp < now) PENDING.delete(k);
    const state = randomBytes(24).toString('base64url');
    PENDING.set(state, { userId: u.id, email: u.email, exp: now + STATE_TTL });
    const url = this.client.authUrl(state, write === '1'); // write=1 — просим право записи (для «приложение → таблица»)
    res.cookie(STATE_COOKIE, state, { httpOnly: true, secure: loadConfig().cookieSecure, sameSite: 'lax', path: '/api/google/oauth', maxAge: 10 * 60_000 });
    return { url };
  }

  @Get('oauth/callback')
  @Public() // пользователь определяется по state, выданному при «Подключить Google» (см. PENDING)
  async callback(@Query() q: Record<string, string>, @Req() req: Request, @Res() res: Response, @ClientIp() ip: string | null) {
    const fail = (m: string) => res.redirect(`/google?error=${encodeURIComponent(m)}`);
    res.clearCookie(STATE_COOKIE, { path: '/api/google/oauth' });
    // Проверка state защищает от подмены ответа (CSRF на этапе OAuth): state одноразовый и привязан к тому, кто начал подключение.
    const st = typeof q.state === 'string' ? q.state : '';
    const p = st ? PENDING.get(st) : undefined;
    if (p) PENDING.delete(st);
    if (q.error) return fail(q.error === 'access_denied' ? 'Доступ не предоставлен' : `Google: ${q.error}`);
    if (!p || p.exp < Date.now() || !q.code) return fail('Недействительный или устаревший ответ авторизации — нажмите «Подключить Google» ещё раз');
    const saved = (req as any).cookies?.[STATE_COOKIE] as string | undefined;
    if (saved && (saved.length !== st.length || !timingSafeEqual(Buffer.from(saved), Buffer.from(st)))) return fail('Недействительный ответ авторизации — повторите подключение');
    const user = await this.prisma.user.findUnique({ where: { id: p.userId }, select: { isActive: true } });
    if (!user?.isActive) return fail('Пользователь отключён');
    const u = { id: p.userId, email: p.email };
    try {
      const t = await this.client.exchangeCode(q.code);
      const data = { email: t.email, refreshTokenEnc: encryptSecret(t.refreshToken), scope: t.scope, canWrite: t.canWrite };
      await this.prisma.googleCredential.upsert({ where: { userId: u.id }, create: { userId: u.id, ...data }, update: data });
      await this.audit.log({ userId: u.id, userEmail: u.email, action: 'google.connect', entity: 'GoogleCredential', meta: { googleEmail: t.email, scope: t.scope, canWrite: t.canWrite }, ip });
      return res.redirect('/google?connected=1');
    } catch (e) { return fail(String((e as any)?.response?.message ?? (e as Error).message)); }
  }

  @Post('oauth/disconnect')
  @RequirePermission('integrations.manage')
  @HttpCode(200)
  async disconnect(@CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    const c = await this.prisma.googleCredential.findUnique({ where: { userId: u.id }, include: { _count: { select: { sources: true } } } });
    if (!c) throw new NotFoundException('Аккаунт не подключён');
    if (c._count.sources) throw new ConflictException('Есть источники, которые читают таблицы через это подключение. Сначала удалите их.');
    await this.prisma.googleCredential.delete({ where: { id: c.id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'google.disconnect', entity: 'GoogleCredential', entityId: c.id, ip });
    return { ok: true };
  }

  // ---- Источники ----
  @Post('sources/inspect')
  @RequirePermission('integrations.manage')
  @HttpCode(200)
  inspect(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const { url } = parse(z.object({ url: z.string().trim().min(10).max(500) }), body);
    return this.sync.inspect(url, u.id);
  }

  @Post('sources')
  @RequirePermission('integrations.manage')
  async create(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({
      url: z.string().trim().min(10).max(500), name: z.string().trim().max(200).optional(), sheetName: z.string().min(1).max(200),
      planYear: z.number().int().min(2000).max(2100), autoSync: z.boolean().default(false), intervalMinutes: z.number().int().default(60), syncNow: z.boolean().default(true),
      liveSync: z.boolean().default(false),
    }), body);
    this.sync.assertInterval(d.intervalMinutes, d.liveSync);
    const src = await this.sync.createSource(d, u, ip);
    if (!d.syncNow) return { source: sourceView(src), sync: null };
    // Сначала синхронизация, потом чтение источника — иначе в ответе будет состояние «до».
    let sync = null, syncError: string | undefined;
    try { sync = await this.sync.sync(src.id, u, ip); } catch (e) { syncError = String((e as any)?.response?.message ?? (e as Error).message); }
    return { source: sourceView(await this.prisma.googleSource.findUniqueOrThrow({ where: { id: src.id } })), sync, syncError };
  }

  /**
   * Ссылки на подключённые Google Таблицы — всем, кто видит договоры (менеджер на сайте видит только свои договоры,
   * а полный реестр смотрит в таблице). Доступ к самой таблице выдаётся в Google («Настройки доступа»).
   */
  @Get('sheet-links')
  @RequirePermission('contracts.view')
  async sheetLinks() {
    const items = await this.prisma.googleSource.findMany({ orderBy: { createdAt: 'asc' }, select: { name: true, spreadsheetId: true, sheetGid: true } });
    const seen = new Set<string>();
    return items.filter((s) => !seen.has(s.spreadsheetId) && seen.add(s.spreadsheetId))
      .map((s) => ({ name: s.name, url: `https://docs.google.com/spreadsheets/d/${s.spreadsheetId}/edit${s.sheetGid ? `#gid=${s.sheetGid}` : ''}` }));
  }

  @Get('sources')
  @RequirePermission('import.view')
  async list() {
    const items = await this.prisma.googleSource.findMany({ orderBy: { createdAt: 'desc' } });
    const batches = await this.prisma.importBatch.findMany({ where: { id: { in: items.map((i) => i.lastBatchId).filter(Boolean) as string[] } }, select: { id: true, status: true } });
    const st = new Map(batches.map((b) => [b.id, b.status]));
    return items.map((s) => sourceView(s, s.lastBatchId ? st.get(s.lastBatchId) ?? 'GONE' : null));
  }

  @Patch('sources/:id')
  @RequirePermission('integrations.manage')
  async update(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({ name: z.string().trim().min(1).max(200).optional(), sheetName: z.string().min(1).max(200).optional(), planYear: z.number().int().min(2000).max(2100).optional(), autoSync: z.boolean().optional(), intervalMinutes: z.number().int().optional(), liveSync: z.boolean().optional(), writeBack: z.boolean().optional(), writePaid: z.boolean().optional() }).strict(), body);
    const before = await this.prisma.googleSource.findUnique({ where: { id }, include: { credential: { select: { canWrite: true } } } });
    if (!before) throw new NotFoundException('Источник не найден');
    const live = d.liveSync ?? before.liveSync;
    if (d.liveSync === false) { d.writeBack = false; d.writePaid = false; if ((d.intervalMinutes ?? before.intervalMinutes) < 15) d.intervalMinutes = 15; }   // без живой синхронизации запись в таблицу не работает — выключается вместе с ней
    if (d.intervalMinutes !== undefined || d.liveSync !== undefined) this.sync.assertInterval(d.intervalMinutes ?? before.intervalMinutes, live);
    const wb = d.writeBack ?? before.writeBack, wp = d.writePaid ?? before.writePaid;
    if (wb && !before.credential?.canWrite) throw new UnprocessableEntityException('Запись в таблицу требует подключённого Google-аккаунта с разрешением на запись: нажмите «Разрешить запись в таблицу» и повторите');
    if (wp && !wb) throw new BadRequestException('Запись оплат возможна только при включённой записи в таблицу');
    if (wb && !live) throw new BadRequestException('Запись в таблицу работает вместе с живой синхронизацией: сначала включите её (иначе изменения таблицы могут быть затёрты)');
    const autoSync = (d.autoSync ?? before.autoSync) || live, interval = d.intervalMinutes ?? before.intervalMinutes;
    const after = await this.prisma.googleSource.update({ where: { id }, data: { ...d, ...(live ? { autoSync: true } : {}), ...(wb && !before.writeBack ? { writeBackAt: new Date() } : {}), nextSyncAt: autoSync ? new Date(Date.now() + interval * 60_000) : null, ...(d.sheetName && d.sheetName !== before.sheetName ? { lastSha: null } : {}) } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'google.source_update', entity: 'GoogleSource', entityId: id, before: sourceView(before), after: sourceView(after), ip });
    return sourceView(after);
  }

  /**
   * Источник, подключённый по публичной ссылке, перевести на подключённый Google-аккаунт (нужно для записи в таблицу).
   * Сначала проверяем, что аккаунт видит эту таблицу; данные и база сравнения не меняются.
   */
  @Post('sources/:id/use-account')
  @RequirePermission('integrations.manage')
  @HttpCode(200)
  async useAccount(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    const s = await this.prisma.googleSource.findUnique({ where: { id } });
    if (!s) throw new NotFoundException('Источник не найден');
    const cred = await this.prisma.googleCredential.findUnique({ where: { userId: u.id } });
    if (!cred) throw new UnprocessableEntityException('Сначала подключите Google-аккаунт (кнопка внизу страницы)');
    await this.client.fetchViaApi(s.spreadsheetId, await this.client.accessToken(cred.refreshTokenEnc)); // нет доступа — понятная ошибка
    const after = await this.prisma.googleSource.update({ where: { id }, data: { mode: 'OAUTH', credentialId: cred.id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'google.source_use_account', entity: 'GoogleSource', entityId: id, before: { mode: s.mode }, after: { mode: 'OAUTH', googleEmail: cred.email, canWrite: cred.canWrite }, ip });
    return sourceView(after);
  }

  @Delete('sources/:id')
  @RequirePermission('integrations.manage')
  async remove(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    const s = await this.prisma.googleSource.findUnique({ where: { id } });
    if (!s) throw new NotFoundException('Источник не найден');
    await this.prisma.googleSource.delete({ where: { id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'google.source_delete', entity: 'GoogleSource', entityId: id, before: sourceView(s), ip });
    return { ok: true };
  }

  @Post('sources/:id/sync')
  @RequirePermission('import.run')
  @HttpCode(200)
  async runSync(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    return this.sync.sync(id, u, ip);
  }
}
