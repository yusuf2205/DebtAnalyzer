import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, RequirePermission } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { GoogleSyncService } from '../google/google-sync.service';

const ser = (c: any) => ({ ...c, id: c.id.toString() });

@Controller('sheet-sync')
export class SheetSyncController {
  constructor(private prisma: PrismaService, private audit: AuditService, private sync: GoogleSyncService) {}

  /**
   * «Версия данных»: номер последней записи журнала аудита. Любое изменение данных (кем угодно, в приложении или из таблицы)
   * пишет в аудит, поэтому номер меняется — открытые экраны опрашивают его и сразу перезагружаются. Дёшево: одно чтение по индексу.
   */
  @Get('version')
  async version() {
    const last = await this.prisma.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
    return { v: last ? last.id.toString() : '0' };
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
