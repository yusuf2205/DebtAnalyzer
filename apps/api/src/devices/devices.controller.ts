import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, GoneException, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Req, Res, StreamableFile, UploadedFile, UploadedFiles, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { imagesToPdf } from './scan-pdf';
import { Throttle } from '@nestjs/throttler';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { sessionCookieName, sessionCookieOptions } from '../auth/cookie';
import { ClientIp, CurrentUser, Public } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { PushService } from '../notifications/push.service';
import { PrismaService } from '../prisma/prisma.service';

const LOGIN_TTL = 3 * 60_000;          // QR-код для входа действует 3 минуты
const SCAN_TTL = 30 * 60_000;          // «Сфотографировать телефоном» — 30 минут
const MAX_SCAN_FILES = 10;
const MAX_FILE = 20 * 1024 * 1024;
const MAX_PAGES = 30;
const SEND_TTL = 24 * 3600_000;
const SAFE_MIME = /^(application\/(pdf|zip|msword|vnd\.(openxmlformats-officedocument\.[a-z.]+|ms-excel|oasis\.opendocument\.[a-z]+))|image\/(jpeg|png|webp|gif|heic|heif)|text\/(plain|csv))$/;
const DRAFT_MAX = 64 * 1024;           // черновик формы — не больше 64 КБ
const PLACE_FRESH = 12 * 3600_000;     // «продолжить» — карточки за последние 12 часов

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** «Windows · Edge», «Android · приложение», «iPhone · Safari» — по строке браузера. */
export function deviceName(ua: string | null | undefined): string {
  const s = ua ?? '';
  if (!s) return 'Неизвестное устройство';
  const os = /Android/i.test(s) ? 'Android' : /iPhone|iPad|iPod/i.test(s) ? (/iPad/i.test(s) ? 'iPad' : 'iPhone') : /Windows/i.test(s) ? 'Windows'
    : /Mac OS X|Macintosh/i.test(s) ? 'Mac' : /CrOS/i.test(s) ? 'Chromebook' : /Linux/i.test(s) ? 'Linux' : 'Устройство';
  const app = /Electron|ProcurementFinance/i.test(s) ? 'приложение для ПК' : /Telegram/i.test(s) ? 'Telegram'
    : /Edg\//.test(s) ? 'Edge' : /OPR\/|Opera/.test(s) ? 'Opera' : /YaBrowser/.test(s) ? 'Яндекс Браузер' : /Firefox\//.test(s) ? 'Firefox'
    : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'браузер';
  return `${os} · ${app}`;
}
const mobile = (ua: string | null | undefined) => /Android|iPhone|iPad|iPod|Mobile/i.test(ua ?? '');

/** Путь на своём сайте (не адрес API и не чужой сайт): «/contracts/…?tab=…». */
const pathSchema = z.string().max(500).regex(/^\/(?!\/)(?!api\/)[^\s]*$/, 'Нужен путь на сайте');
const linkIdSecret = z.object({ id: z.string().uuid(), secret: z.string().min(20).max(100) });

/**
 * Связка устройств одного сотрудника:
 * — «Мои устройства»: где выполнен вход, выйти на одном или на всех (вместе со входом уходят и push-уведомления устройства);
 * — вход на компьютере по QR-коду с телефона (телефон, где сотрудник уже вошёл, разрешает вход);
 * — телефон как сканер для компьютера: снимок или файл с телефона сразу попадает в «Загрузить договор» на компьютере;
 * — «Открыть на телефоне / на компьютере»: страница уходит уведомлением на другие устройства;
 * — «Продолжить с того места»: последняя открытая карточка на другом устройстве;
 * — общие черновики форм.
 */
@Controller('devices')
export class DevicesController {
  constructor(private prisma: PrismaService, private auth: AuthService, private push: PushService, private audit: AuditService) {}

  private async sweep() {
    await this.prisma.deviceLink.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 3600_000) } } });
  }

  // ───── Мои устройства ─────
  @Get()
  async list(@CurrentUser() u: AuthUser) {
    const rows = await this.prisma.session.findMany({
      where: { userId: u.id, revokedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' },
      include: { _count: { select: { pushSubscriptions: true } } },
    });
    const items = rows.map((s) => ({
      id: s.id, name: deviceName(s.userAgent), mobile: mobile(s.userAgent), ip: s.ip, createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt ?? s.createdAt, current: s.id === u.sessionId, push: s._count.pushSubscriptions > 0,
    }));
    items.sort((a, b) => Number(b.current) - Number(a.current) || +new Date(b.lastSeenAt) - +new Date(a.lastSeenAt));
    return { items };
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    if (id === u.sessionId) throw new BadRequestException('Это устройство — для выхода нажмите «Выйти»');
    const r = await this.prisma.session.updateMany({ where: { id, userId: u.id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!r.count) throw new NotFoundException('Устройство не найдено');
    await this.prisma.pushSubscription.deleteMany({ where: { sessionId: id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'auth.device_logout', entity: 'Session', entityId: id, ip });
  }

  @Post('logout-others')
  async revokeOthers(@CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    const r = await this.prisma.session.updateMany({ where: { userId: u.id, id: { not: u.sessionId }, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.prisma.pushSubscription.deleteMany({ where: { userId: u.id, OR: [{ sessionId: null }, { sessionId: { not: u.sessionId } }] } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'auth.logout_others', entity: 'User', entityId: u.id, meta: { sessions: r.count }, ip });
    return { revoked: r.count };
  }

  // ───── Вход на компьютере по QR-коду ─────
  /** Компьютер (без входа): новый QR-код. Секрет возвращается один раз и в базе не хранится. */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('qr-login')
  async qrStart(@Req() req: Request) {
    await this.sweep();
    const secret = randomBytes(24).toString('base64url');
    const l = await this.prisma.deviceLink.create({
      data: { kind: 'login', secretHash: sha(secret), requesterUa: req.headers['user-agent']?.slice(0, 300) ?? null, requesterIp: req.ip ?? null, expiresAt: new Date(Date.now() + LOGIN_TTL) },
    });
    return { id: l.id, secret, expiresAt: l.expiresAt };
  }

  /** Компьютер ждёт: разрешили на телефоне — создаётся сессия и ставится cookie (один раз). */
  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('qr-login/poll')
  @HttpCode(200)
  async qrPoll(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { id, secret } = parse(linkIdSecret, body);
    const l = await this.prisma.deviceLink.findUnique({ where: { id } });
    if (!l || l.kind !== 'login' || !sameHash(l.secretHash, sha(secret))) throw new NotFoundException('QR-код не найден — обновите его');
    if (l.status === 'denied') return { status: 'denied' as const };
    if (l.status === 'done') return { status: 'expired' as const };
    if (l.expiresAt < new Date()) return { status: 'expired' as const };
    if (l.status !== 'approved' || !l.userId) return { status: 'pending' as const };
    const taken = await this.prisma.deviceLink.updateMany({ where: { id, status: 'approved' }, data: { status: 'done' } });
    if (taken.count !== 1) return { status: 'expired' as const };
    const r = await this.auth.loginByDevice(l.userId, req.ip ?? null, req.headers['user-agent'] ?? null, l.id);
    res.cookie(sessionCookieName(), r.token, sessionCookieOptions(r.expiresAt));
    const u = r.user;
    return { status: 'approved' as const, user: { id: u.id, email: u.email, name: u.name, role: u.role, customRole: u.customRole, permissions: u.permissions, mustChangePassword: u.mustChangePassword, csrfToken: u.csrfToken, hiddenNav: await this.auth.hiddenNav(u) } };
  }

  /** Телефон отсканировал QR-код: что за ссылка (для экрана подтверждения). */
  @Post('links/info')
  @HttpCode(200)
  async linkInfo(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const l = await this.link(body);
    if ((l.kind === 'scan' || l.kind === 'send') && l.userId !== u.id) throw new ForbiddenException('Этот QR-код открыт другим сотрудником — войдите на телефоне под своим именем');
    const file = l.kind === 'send' ? await this.prisma.deviceFile.findFirst({ where: { linkId: l.id }, select: { name: true, size: true, mime: true } }) : null;
    return { kind: l.kind, status: l.status, device: deviceName(l.requesterUa), ip: l.requesterIp, createdAt: l.createdAt, expiresAt: l.expiresAt, files: l.kind === 'scan' ? await this.prisma.deviceFile.count({ where: { linkId: l.id } }) : 0, file };
  }

  @Post('links/approve')
  @HttpCode(200)
  async approve(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const l = await this.link(body);
    if (l.kind !== 'login') throw new BadRequestException('Это не вход');
    const r = await this.prisma.deviceLink.updateMany({ where: { id: l.id, status: 'pending', expiresAt: { gt: new Date() } }, data: { status: 'approved', userId: u.id } });
    if (r.count !== 1) throw new GoneException('QR-код уже использован или устарел — обновите его на компьютере');
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'auth.qr_approved', entity: 'DeviceLink', entityId: l.id, meta: { device: deviceName(l.requesterUa), requesterIp: l.requesterIp }, ip });
    return { ok: true };
  }

  @Post('links/deny')
  @HttpCode(200)
  async deny(@Body() body: unknown) {
    const l = await this.link(body);
    await this.prisma.deviceLink.updateMany({ where: { id: l.id, status: 'pending' }, data: { status: 'denied' } });
    return { ok: true };
  }

  private async link(body: unknown) {
    const { id, secret } = parse(linkIdSecret, body);
    const l = await this.prisma.deviceLink.findUnique({ where: { id } });
    if (!l || !sameHash(l.secretHash, sha(secret))) throw new NotFoundException('QR-код не найден — обновите его');
    if (l.expiresAt < new Date()) throw new GoneException('QR-код устарел — обновите его на компьютере');
    return l;
  }

  // ───── Файл с компьютера на телефон ─────
  /**
   * Компьютер: отправить файл (акт сверки, записка, договор) на свой телефон — push со ссылкой и QR-код; на телефоне
   * файл открывается или пересылается («Поделиться» — Telegram, WhatsApp, почта). Ссылка живёт сутки.
   */
  @Post('send-file')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE, files: 1 } }))
  async sendFile(@CurrentUser() u: AuthUser, @UploadedFile() file: Express.Multer.File | undefined, @Body() body: unknown, @Req() req: Request, @ClientIp() ip: string | null) {
    await this.sweep();
    if (!file?.buffer?.length) throw new BadRequestException('Файл не получен');
    const raw = (body as { name?: unknown }).name;
    const name = ((typeof raw === 'string' && raw.trim()) || Buffer.from(file.originalname, 'latin1').toString('utf8')).replace(/[\\/\0]/g, '_').trim().slice(0, 200) || 'Файл';
    const secret = randomBytes(24).toString('base64url');
    const l = await this.prisma.deviceLink.create({
      data: { kind: 'send', secretHash: sha(secret), userId: u.id, requesterUa: req.headers['user-agent']?.slice(0, 300) ?? null, requesterIp: ip, expiresAt: new Date(Date.now() + SEND_TTL) },
    });
    // HTML, SVG и прочее «исполняемое» браузером отдаём как простой файл — открыть его как страницу сайта нельзя
    const mime = SAFE_MIME.test(file.mimetype ?? '') ? file.mimetype : 'application/octet-stream';
    await this.prisma.deviceFile.create({ data: { linkId: l.id, name, mime, size: file.size, data: new Uint8Array(file.buffer) } });
    const path = `/link#${l.id}.${secret}`;
    const from = mobile(l.requesterUa) ? 'с телефона' : 'с компьютера';
    const sent = await this.push.pushOthers(u.id, u.sessionId, { title: `📲 Файл ${from}: ${name}`.slice(0, 120), body: 'Нажмите, чтобы открыть или переслать (Telegram, WhatsApp, почта).', url: path });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'device.send_file', entity: 'DeviceLink', entityId: l.id, after: { name, size: file.size }, ip });
    return { id: l.id, secret, path, sent, name, expiresAt: l.expiresAt };
  }

  /** Телефон: скачать присланный файл (ссылка действует сутки, файл можно открыть несколько раз). */
  @Post('send-file/get')
  @HttpCode(200)
  async sendFileGet(@CurrentUser() u: AuthUser, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const l = await this.link(body);
    if (l.kind !== 'send' || l.userId !== u.id) throw new ForbiddenException('Этот файл отправлен другим сотрудником — войдите под своим именем');
    const f = await this.prisma.deviceFile.findFirst({ where: { linkId: l.id } });
    if (!f) throw new NotFoundException('Файл не найден');
    res.set({ 'content-type': f.mime, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'x-name': encodeURIComponent(f.name) });
    return new StreamableFile(Buffer.from(f.data));
  }

  // ───── Телефон как сканер для компьютера ─────
  /** Компьютер: «Сфотографировать телефоном» — QR-код и уведомление на телефоны сотрудника. */
  @Post('scan')
  async scanStart(@CurrentUser() u: AuthUser, @Req() req: Request) {
    await this.sweep();
    const secret = randomBytes(24).toString('base64url');
    const l = await this.prisma.deviceLink.create({
      data: { kind: 'scan', secretHash: sha(secret), userId: u.id, requesterUa: req.headers['user-agent']?.slice(0, 300) ?? null, requesterIp: req.ip ?? null, expiresAt: new Date(Date.now() + SCAN_TTL) },
    });
    const path = `/link#${l.id}.${secret}`;
    const sent = await this.push.pushOthers(u.id, u.sessionId, { title: '📷 Сфотографируйте документ', body: `Для «Загрузить договор» на ${deviceName(l.requesterUa)} — нажмите, чтобы открыть камеру.`, url: path });
    return { id: l.id, secret, path, sent, expiresAt: l.expiresAt };
  }

  /** Телефон: отправить снимок или файл на компьютер. */
  @Post('scan/files')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE, files: 1 } }))
  async scanUpload(@CurrentUser() u: AuthUser, @UploadedFile() file: Express.Multer.File | undefined, @Body() body: unknown) {
    const l = await this.link(body);
    if (l.kind !== 'scan' || l.userId !== u.id) throw new ForbiddenException('Этот QR-код открыт другим сотрудником — войдите на телефоне под своим именем');
    if (!file?.buffer?.length) throw new BadRequestException('Файл не получен');
    if (!/^(application\/pdf|image\/(jpeg|png|webp|heic|heif)|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document)$/.test(file.mimetype)) throw new BadRequestException('Нужен PDF, Word (.docx) или фото');
    if ((await this.prisma.deviceFile.count({ where: { linkId: l.id } })) >= MAX_SCAN_FILES) throw new BadRequestException(`Не больше ${MAX_SCAN_FILES} файлов за раз`);
    const name = Buffer.from(file.originalname, 'latin1').toString('utf8').replace(/[\\/\0]/g, '_').slice(0, 200) || 'Снимок.jpg';
    const f = await this.prisma.deviceFile.create({ data: { linkId: l.id, name, mime: file.mimetype, size: file.size, data: new Uint8Array(file.buffer) }, select: { id: true } });
    return { id: f.id };
  }

  /** Телефон: несколько снятых страниц → один PDF на компьютер (страницы по порядку). */
  @Post('scan/pdf')
  @UseInterceptors(FilesInterceptor('pages', MAX_PAGES, { limits: { fileSize: MAX_FILE } }))
  async scanPdf(@CurrentUser() u: AuthUser, @UploadedFiles() files: Express.Multer.File[] | undefined, @Body() body: unknown) {
    const l = await this.link(body);
    if (l.kind !== 'scan' || l.userId !== u.id) throw new ForbiddenException('Этот QR-код открыт другим сотрудником — войдите на телефоне под своим именем');
    if (!files?.length) throw new BadRequestException('Страницы не получены');
    if (files.some((f) => !/^image\/(jpeg|png)$/.test(f.mimetype))) throw new BadRequestException('Страницы — только снимки JPEG или PNG');
    if ((await this.prisma.deviceFile.count({ where: { linkId: l.id } })) >= MAX_SCAN_FILES) throw new BadRequestException(`Не больше ${MAX_SCAN_FILES} файлов за раз`);
    const raw = (body as { name?: unknown }).name;
    const base = (typeof raw === 'string' ? raw : '').replace(/[\\/\0]/g, '_').replace(/\.pdf$/i, '').trim().slice(0, 150) || `Скан ${new Date().toISOString().slice(0, 10)}`;
    const name = `${base}.pdf`;
    let pdf: Buffer;
    try { pdf = await imagesToPdf(files.map((f) => f.buffer), base); } catch { throw new BadRequestException('Не удалось собрать PDF из снимков — сфотографируйте ещё раз'); }
    if (pdf.length > MAX_FILE * 3) throw new BadRequestException('Слишком большой PDF — снимите меньше страниц за раз');
    const f = await this.prisma.deviceFile.create({ data: { linkId: l.id, name, mime: 'application/pdf', size: pdf.length, data: new Uint8Array(pdf) }, select: { id: true } });
    return { id: f.id, name, pages: files.length };
  }

  /** Компьютер ждёт файлы (только свой сеанс «сфотографировать»). */
  @Get('scan/:id')
  async scanState(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const l = await this.prisma.deviceLink.findUnique({ where: { id }, include: { files: { select: { id: true, name: true, mime: true, size: true }, orderBy: { createdAt: 'asc' } } } });
    if (!l || l.kind !== 'scan' || l.userId !== u.id) throw new NotFoundException('Не найдено');
    return { expired: l.expiresAt < new Date(), files: l.files };
  }

  /** Компьютер забирает файл — после этого он удаляется с сервера. */
  @Post('scan/:id/files/:fid/take')
  @HttpCode(200)
  async scanTake(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('fid', ParseUUIDPipe) fid: string, @Res({ passthrough: true }) res: Response) {
    const f = await this.prisma.deviceFile.findUnique({ where: { id: fid }, include: { link: true } });
    if (!f || f.linkId !== id || f.link.userId !== u.id) throw new NotFoundException('Файл не найден');
    await this.prisma.deviceFile.delete({ where: { id: fid } });
    res.set({ 'content-type': f.mime, 'cache-control': 'no-store', 'x-name': encodeURIComponent(f.name) });
    return new StreamableFile(Buffer.from(f.data));
  }

  // ───── Открыть на другом устройстве ─────
  @Post('send')
  async send(@CurrentUser() u: AuthUser, @Body() body: unknown, @Req() req: Request) {
    const { path, title } = parse(z.object({ path: pathSchema, title: z.string().trim().max(150).optional() }), body);
    const from = mobile(req.headers['user-agent']) ? 'с телефона' : 'с компьютера';
    const sent = await this.push.pushOthers(u.id, u.sessionId, { title: `📲 ${title || 'Страница'}`, body: `Отправлено ${from} — нажмите, чтобы открыть.`, url: path });
    return { sent };
  }

  // ───── Продолжить с того места ─────
  @Put('place')
  @HttpCode(204)
  async place(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const { path, title } = parse(z.object({ path: pathSchema, title: z.string().trim().min(1).max(150) }), body);
    await this.prisma.recentPlace.upsert({ where: { sessionId: u.sessionId }, create: { userId: u.id, sessionId: u.sessionId, path, title }, update: { path, title, at: new Date() } });
  }

  /** Карточка, открытая на другом устройстве позже, чем здесь что-то открывали. */
  @Get('continue')
  async continueFrom(@CurrentUser() u: AuthUser) {
    const mine = await this.prisma.recentPlace.findUnique({ where: { sessionId: u.sessionId } });
    const since = new Date(Math.max(Date.now() - PLACE_FRESH, mine ? mine.at.getTime() : 0));
    const p = await this.prisma.recentPlace.findFirst({
      where: { userId: u.id, sessionId: { not: u.sessionId }, at: { gt: since }, session: { revokedAt: null }, ...(mine ? { path: { not: mine.path } } : {}) },
      orderBy: { at: 'desc' }, include: { session: { select: { userAgent: true } } },
    });
    return { place: p ? { id: p.id, path: p.path, title: p.title, at: p.at, device: deviceName(p.session.userAgent), mobile: mobile(p.session.userAgent) } : null };
  }

  // ───── Общие черновики ─────
  @Get('drafts/:key')
  async draft(@CurrentUser() u: AuthUser, @Param('key') key: string) {
    const d = await this.prisma.draft.findUnique({ where: { userId_key: { userId: u.id, key: draftKey(key) } } });
    return { draft: d ? { data: d.data, updatedAt: d.updatedAt, device: d.device } : null };
  }

  @Put('drafts/:key')
  @HttpCode(204)
  async saveDraft(@CurrentUser() u: AuthUser, @Param('key') key: string, @Body() body: unknown, @Req() req: Request) {
    const { data } = parse(z.object({ data: z.record(z.string(), z.unknown()) }), body);
    if (JSON.stringify(data).length > DRAFT_MAX) throw new BadRequestException('Черновик слишком большой');
    const k = draftKey(key);
    const device = deviceName(req.headers['user-agent']);
    await this.prisma.draft.upsert({ where: { userId_key: { userId: u.id, key: k } }, create: { userId: u.id, key: k, data: data as object, device }, update: { data: data as object, device } });
  }

  @Delete('drafts/:key')
  @HttpCode(204)
  async dropDraft(@CurrentUser() u: AuthUser, @Param('key') key: string) {
    await this.prisma.draft.deleteMany({ where: { userId: u.id, key: draftKey(key) } });
  }
}

function draftKey(k: string) {
  if (!/^[a-z0-9][a-z0-9:_-]{0,80}$/i.test(k)) throw new BadRequestException('Неверный ключ черновика');
  return k;
}
