import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, Public, RequirePermission } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { DocBotService } from './doc-bot.service';
import { STAGES, type Stage } from './memo-format';
import { MemosService, TemplateSchema } from './memos.service';

const pdfHeaders = (res: Response, filename: string, inline: boolean) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="memo.pdf"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
};

/**
 * Служебные записки на оплату. Создание — из приложения (выбор договора) или из Telegram-бота документов.
 * Печатная форма открывается по ссылке с длинным случайным токеном без входа — чтобы распечатать с любого устройства.
 */
@Controller('memos')
export class MemosController {
  constructor(private prisma: PrismaService, private memos: MemosService, private bot: DocBotService, private audit: AuditService) {}

  @Get()
  @RequirePermission('payments.view')
  async list(@Query() raw: Record<string, string>) {
    const q = parse(z.object({ contractId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(1000).default(300) }), raw);
    const items = await this.prisma.paymentMemo.findMany({
      where: { contractId: q.contractId }, orderBy: { seq: 'desc' }, take: q.limit,
      include: { contract: { select: { id: true, number: true, supplier: { select: { id: true, name: true } } } } },
    });
    const reqIds = items.map((m) => m.requestId).filter(Boolean) as string[];
    const reqs = new Map((await this.prisma.paymentRequest.findMany({ where: { id: { in: reqIds } }, select: { id: true, status: true } })).map((r) => [r.id, r.status]));
    return {
      items: items.map((m) => ({
        id: m.id, number: m.number, memoDate: m.memoDate.toISOString().slice(0, 10), contract: { id: m.contract.id, number: m.contract.number }, supplier: m.contract.supplier,
        amount: m.amount.toFixed(2), currency: m.currency, percent: m.percent.toString(), stage: m.stage, stageLabel: STAGES[m.stage as Stage] ?? m.stage, note: m.note,
        responsible: m.responsible, source: m.source, status: m.status, requestId: m.requestId, requestStatus: m.requestId ? reqs.get(m.requestId) ?? null : null,
        createdAt: m.createdAt, viewUrl: this.memos.publicUrl(m.viewToken),
      })),
    };
  }

  /** Расчёт для формы: сколько оплачено, остаток, график и варианты суммы. */
  @Get('suggest')
  @RequirePermission('payments.create')
  async suggest(@Query() raw: Record<string, string>) {
    const { contractId } = parse(z.object({ contractId: z.string().uuid() }), raw);
    const s = await this.memos.contractState(contractId);
    const c = s.contract;
    return {
      contract: { id: c.id, number: c.number, contractDate: c.contractDate?.toISOString().slice(0, 10) ?? null, currency: c.currency, project: c.project, status: c.status, supplier: c.supplier },
      pending: s.pending, ...s.suggestion,
    };
  }

  @Post()
  @RequirePermission('payments.create')
  async create(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({
      contractId: z.string().uuid(), option: z.enum(['term', 'rest']).optional(), custom: z.string().trim().min(1).max(50).optional(), orderNo: z.string().trim().max(100).optional(),
    }).strict().refine((x) => !!x.option !== !!x.custom, 'Укажите вариант или свою сумму/процент'), body);
    const m = await this.memos.create({ contractId: d.contractId, choice: d.option ? { option: d.option } : { custom: d.custom! }, userId: u.id, userName: u.name, userEmail: u.email, source: 'WEB', orderNo: d.orderNo, ip });
    return { id: m.id, number: m.number, viewUrl: this.memos.publicUrl(m.viewToken) };
  }

  @Post(':id/cancel')
  @RequirePermission('payments.create')
  @HttpCode(204)
  async cancel(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    await this.memos.cancel(id, u.id, u.email, ip);
  }

  @Get(':id/pdf')
  @RequirePermission('payments.view')
  async pdf(@Param('id', ParseUUIDPipe) id: string, @Res({ passthrough: true }) res: Response) {
    const { buf, filename } = await this.memos.pdf(id);
    pdfHeaders(res, filename, true);
    return new StreamableFile(buf);
  }

  /** Публичная ссылка «посмотреть и распечатать» (из Telegram): только по случайному токену, без входа. */
  @Public()
  @Get('p/:token')
  async publicPdf(@Param('token') token: string, @Res({ passthrough: true }) res: Response) {
    if (!/^[A-Za-z0-9_-]{32}$/.test(token)) throw new NotFoundException('Записка не найдена');
    const m = await this.prisma.paymentMemo.findUnique({ where: { viewToken: token }, select: { id: true } });
    if (!m) throw new NotFoundException('Записка не найдена');
    const { buf, filename } = await this.memos.pdf(m.id);
    pdfHeaders(res, filename, true);
    return new StreamableFile(buf);
  }

  @Get('template')
  @RequirePermission('payments.view')
  template() { return this.memos.template(); }

  @Put('template')
  @RequirePermission('settings.manage')
  async saveTemplate(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const before = await this.memos.template();
    const t = parse(TemplateSchema, body);
    await this.memos.saveTemplate(t, u.id);
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'memo.template', entity: 'AppSetting', entityId: 'memoTemplate', before, after: t, ip });
    return t;
  }

  // ───────── Привязка Telegram (бот документов) ─────────

  @Get('telegram')
  @RequirePermission('payments.view')
  async telegram(@CurrentUser() u: AuthUser) {
    const links = await this.prisma.telegramLink.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'asc' } });
    const c = loadConfig();
    return {
      botConfigured: this.bot.configured(), aiConfigured: !!c.ANTHROPIC_API_KEY, botUsername: await this.bot.botUsername(),
      links: links.map((l) => ({ id: l.telegramUserId.toString(), username: l.username, createdAt: l.createdAt })),
    };
  }

  @Post('telegram/link')
  @RequirePermission('payments.create')
  async linkCode(@CurrentUser() u: AuthUser) {
    await this.prisma.botLinkCode.deleteMany({ where: { OR: [{ userId: u.id }, { expiresAt: { lt: new Date() } }] } });
    const code = Array.from({ length: 10 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[randomInt(32)]).join('');
    const expiresAt = new Date(Date.now() + 15 * 60_000);
    await this.prisma.botLinkCode.create({ data: { code, userId: u.id, expiresAt } });
    const name = await this.bot.botUsername();
    return { code, expiresAt, botUsername: name, deepLink: name ? `https://t.me/${name}?start=${code}` : null };
  }

  @Delete('telegram/:tgId')
  @RequirePermission('payments.view')
  @HttpCode(204)
  async unlink(@CurrentUser() u: AuthUser, @Param('tgId') tgId: string, @ClientIp() ip: string | null) {
    if (!/^\d{1,20}$/.test(tgId)) throw new NotFoundException();
    const r = await this.prisma.telegramLink.deleteMany({ where: { telegramUserId: BigInt(tgId), userId: u.id } });
    if (!r.count) throw new NotFoundException('Привязка не найдена');
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'telegram.unlink', entity: 'TelegramLink', entityId: tgId, ip });
  }
}
