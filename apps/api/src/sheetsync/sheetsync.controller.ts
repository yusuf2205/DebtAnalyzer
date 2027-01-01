import { Body, ConflictException, Controller, Delete, Get, HttpCode, Logger, NotFoundException, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, Public, RequirePermission } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { GoogleSyncService } from '../google/google-sync.service';
import { SheetActionsService } from './sheet-actions.service';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const ser = (c: any) => ({ ...c, id: c.id.toString() });

@Controller('sheet-sync')
export class SheetSyncController {
  private log = new Logger('SheetHook');
  private hookTimers = new Map<string, NodeJS.Timeout>();
  constructor(private prisma: PrismaService, private audit: AuditService, private sync: GoogleSyncService, private actions: SheetActionsService) {}

  /**
   * «Версия данных»: номер последней записи журнала аудита. Любое изменение данных (кем угодно, в приложении или из таблицы)
   * пишет в аудит, поэтому номер меняется — открытые экраны опрашивают его и сразу перезагружаются. Дёшево: одно чтение по индексу.
   */
  @Get('version')
  async version() {
    const [last, note] = await Promise.all([
      this.prisma.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } }),
      // новое личное уведомление (колокольчик) — тоже повод открытым экранам проверить, что пришло
      this.prisma.userNotification.findFirst({ orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    ]);
    return { v: `${last ? last.id.toString() : '0'}${note ? `.${note.createdAt.getTime()}` : ''}` };
  }

  /**
   * Мгновенные обновления (Server-Sent Events): сервер сам сообщает открытым экранам новую версию данных, как только
   * она меняется. Одна проверка версии в секунду на весь сервер (не на каждого пользователя) — изменения из воркера,
   * Google Sheets и банка видны так же, как правки в приложении. Если поток недоступен, экраны продолжают опрос version.
   */
  @Get('stream')
  stream(@Res() res: Response) {
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',   // no-transform: прокси не сжимает и не копит поток
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    const send = (v: string) => res.write(`data: ${v}\n\n`);
    if (SheetSyncController.liveVersion !== null) send(SheetSyncController.liveVersion);
    SheetSyncController.liveClients.add(send);
    this.ensureLivePoll();
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);   // Cloudflare закрывает молчащее соединение через 100 с
    // Именно res: у входящего запроса «close» наступает сразу после чтения (у GET — тут же), а не при обрыве соединения
    res.on('close', () => { clearInterval(ping); SheetSyncController.liveClients.delete(send); });
  }

  private static liveClients = new Set<(v: string) => void>();
  private static liveVersion: string | null = null;
  private static liveTimer: NodeJS.Timeout | null = null;
  private ensureLivePoll() {
    if (SheetSyncController.liveTimer) return;
    const tick = async () => {
      if (!SheetSyncController.liveClients.size) { SheetSyncController.liveTimer = null; return; }
      try {
        const { v } = await this.version();
        if (v !== SheetSyncController.liveVersion) { SheetSyncController.liveVersion = v; SheetSyncController.liveClients.forEach((f) => f(v)); }
      } catch { /* БД недоступна — следующая попытка через секунду */ }
      SheetSyncController.liveTimer = setTimeout(tick, 1000);
    };
    SheetSyncController.liveTimer = setTimeout(tick, 0);
  }

  // ---- изменения из Google Sheets: только тем, у кого есть право sheets.changes ----
  @Get('changes')
  @RequirePermission('sheets.changes')
  async changes(@Query() raw: Record<string, string>) {
    const q = parse(z.object({ unseen: z.enum(['0', '1']).optional(), contractId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), raw);
    const where = { ...(q.unseen === '1' ? { seenAt: null } : {}), ...(q.contractId ? { contractId: q.contractId } : {}) };
    const [items, unseen] = await Promise.all([
      this.prisma.sheetChange.findMany({ where, orderBy: { id: 'desc' }, take: q.limit }),
      this.prisma.sheetChange.count({ where: { seenAt: null } }),
    ]);
    return { items: items.map(ser), unseen };
  }

  /** Число непросмотренных изменений и последнее — для значка в меню (опрашивается часто, поэтому отдельная лёгкая выборка). */
  @Get('changes/count')
  @RequirePermission('sheets.changes')
  async count() {
    const [unseen, last] = await Promise.all([this.prisma.sheetChange.count({ where: { seenAt: null } }), this.prisma.sheetChange.findFirst({ orderBy: { id: 'desc' }, select: { id: true, at: true } })]);
    return { unseen, lastId: last?.id.toString() ?? null, lastAt: last?.at ?? null };
  }

  /** Непросмотренные изменения по договорам: для подсветки строк в списке договоров. */
  @Get('changes/summary')
  @RequirePermission('sheets.changes')
  async summary() {
    const rows = await this.prisma.sheetChange.findMany({ where: { seenAt: null, contractId: { not: null } }, orderBy: { id: 'desc' }, take: 3000, select: { contractId: true, field: true, kind: true, at: true } });
    const byContract: Record<string, { count: number; fields: string[]; lastAt: Date }> = {};
    for (const r of rows) {
      const e = (byContract[r.contractId!] ??= { count: 0, fields: [], lastAt: r.at });
      e.count++; if (r.field && !e.fields.includes(r.field) && e.fields.length < 6) e.fields.push(r.field);
    }
    return { byContract };
  }

  /** Отметить просмотренным: выбранные записи, все изменения по договору или все. */
  @Post('changes/seen')
  @RequirePermission('sheets.changes')
  async seen(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const d = parse(z.object({ ids: z.array(z.string().regex(/^\d+$/)).max(1000).optional(), contractId: z.string().uuid().optional(), all: z.boolean().optional() }).strict(), body);
    const where = d.all ? { seenAt: null } : d.contractId ? { seenAt: null, contractId: d.contractId } : d.ids?.length ? { seenAt: null, id: { in: d.ids.map((x) => BigInt(x)) } } : null;
    if (!where) return { updated: 0 };
    const r = await this.prisma.sheetChange.updateMany({ where, data: { seenAt: new Date(), seenById: u.id } });
    return { updated: r.count };
  }

  /** Вернуть значение как было до правки в таблице (поле договора или неделя плана). */
  @Post('changes/:id/revert')
  @RequirePermission('sheets.changes')
  revert(@CurrentUser() u: AuthUser, @Param('id') id: string, @ClientIp() ip: string | null) {
    if (!/^\d{1,18}$/.test(id)) throw new NotFoundException('Запись не найдена');
    return this.actions.revert(id, u, ip);
  }

  /** Строку удалили в таблице — отправить договор в архив. */
  @Post('changes/:id/archive')
  @RequirePermission('sheets.changes')
  archive(@CurrentUser() u: AuthUser, @Param('id') id: string, @ClientIp() ip: string | null) {
    if (!/^\d{1,18}$/.test(id)) throw new NotFoundException('Запись не найдена');
    return this.actions.archiveRemoved(id, u, ip);
  }

  // ---- «таблица сообщает о правке»: Apps Script в таблице вызывает этот адрес при каждом изменении ----

  /** Выдать новый ключ (старый перестаёт работать). Ключ показывается один раз — хранится только его хеш. */
  @Post('sources/:id/hook')
  @RequirePermission('integrations.manage')
  async newHook(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    const src = await this.prisma.googleSource.findUnique({ where: { id }, select: { id: true, liveSync: true } });
    if (!src) throw new NotFoundException('Источник не найден');
    if (!src.liveSync) throw new ConflictException('Сначала включите мгновенную синхронизацию');
    const token = randomBytes(24).toString('base64url');
    await this.prisma.googleSource.update({ where: { id }, data: { hookTokenHash: sha256(token) } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'google.hook_create', entity: 'GoogleSource', entityId: id, ip });
    return { token, path: `/api/sheet-sync/hook/${token}` };
  }

  @Delete('sources/:id/hook')
  @RequirePermission('integrations.manage')
  async dropHook(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    await this.prisma.googleSource.updateMany({ where: { id }, data: { hookTokenHash: null } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'google.hook_delete', entity: 'GoogleSource', entityId: id, ip });
    return { ok: true };
  }

  /**
   * Вызывается из таблицы (без входа в приложение — ключ в адресе). Только запускает синхронизацию через 3 с
   * (серия правок — одна синхронизация); ничего не читает и не возвращает. Неверный ключ — 404.
   */
  @Post('hook/:token')
  @Public()
  @HttpCode(202)
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  async hook(@Param('token') token: string) {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new NotFoundException();
    const src = await this.prisma.googleSource.findUnique({ where: { hookTokenHash: sha256(token) }, select: { id: true, liveSync: true } });
    if (!src) throw new NotFoundException();
    if (!src.liveSync) return { ok: false };
    if (!this.hookTimers.has(src.id)) {
      const t = setTimeout(async () => {
        this.hookTimers.delete(src.id);
        try { await this.sync.sync(src.id, null); }
        catch (e) {
          // идёт другая синхронизация — пусть воркер подхватит на ближайшем такте
          await this.prisma.googleSource.update({ where: { id: src.id }, data: { nextSyncAt: new Date() } }).catch(() => {});
          if (!(e instanceof ConflictException)) this.log.warn(`Синхронизация по сигналу таблицы: ${(e as Error).message}`);
        }
      }, 3000);
      t.unref?.();
      this.hookTimers.set(src.id, t);
    }
    return { ok: true };
  }

  /**
   * Синхронизировать источник сейчас (принять изменения из таблицы и записать правки приложения).
   * force — разрешить запись большого числа ячеек за раз (защита от случайной массовой перезаписи при первом включении).
   */
  @Post('sources/:id/run')
  @RequirePermission('integrations.manage')
  async run(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({ force: z.boolean().default(false) }).strict(), body ?? {});
    if (d.force) await this.audit.log({ userId: u.id, userEmail: u.email, action: 'sheet.push_force', entity: 'GoogleSource', entityId: id, ip });
    const r = await this.sync.sync(id, u, ip, { force: d.force });
    const src = await this.prisma.googleSource.findUnique({ where: { id }, select: { lastPush: true } });
    return { sync: r, push: src?.lastPush ?? null };
  }
}
