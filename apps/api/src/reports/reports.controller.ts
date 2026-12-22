import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, RequirePermission } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { sendCsv, sendPdf, sendXlsx } from './exporters';
import { CATALOG } from './report-types';
import { reportQuery, ReportsService } from './reports.service';
import { contractScope, seesAllContracts } from '../common/contract-scope';
import { PrismaService } from '../prisma/prisma.service';

@Controller('reports')
export class ReportsController {
  constructor(private svc: ReportsService, private audit: AuditService, private prisma: PrismaService) {}

  // ---- Акт сверки с контрагентом: смотреть и скачивать может каждый, кто видит контрагента (раздел «Отчёты» не нужен).
  // Акт — документ для контрагента, поэтому в нём все договоры с ним, а не только видимые сотруднику.
  private async statementQuery(u: AuthUser, supplierId: string, raw: Record<string, string>) {
    const s = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true, _count: { select: { contracts: true } } } });
    if (!s) throw new NotFoundException('Контрагент не найден');
    if (!seesAllContracts(u) && s._count.contracts > 0 && !(await this.prisma.contract.count({ where: { AND: [{ supplierId }, contractScope(u)] } })))
      throw new NotFoundException('Контрагент не найден');
    const { asOf, status, currency } = parse(reportQuery.pick({ asOf: true, status: true, currency: true }), { asOf: raw.asOf, status: raw.status, currency: raw.currency });
    return { asOf, status, currency, supplierId };
  }

  @Get('statement/:supplierId')
  @RequirePermission('suppliers.view')
  async statement(@Param('supplierId', ParseUUIDPipe) supplierId: string, @Query() raw: Record<string, string>, @CurrentUser() u: AuthUser) {
    return this.svc.build('supplier-statement', await this.statementQuery(u, supplierId, raw) as any);
  }

  @Get('statement/:supplierId/export')
  @RequirePermission('suppliers.view')
  async statementExport(@Param('supplierId', ParseUUIDPipe) supplierId: string, @Query() raw: Record<string, string>, @Res() res: Response, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    const format = parse(z.object({ format: z.enum(['xlsx', 'pdf']) }), { format: raw.format }).format;
    const q = await this.statementQuery(u, supplierId, raw);
    const report = await this.svc.build('supplier-statement', q as any);
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'export.report', entity: 'Report', entityId: 'supplier-statement', meta: { format, filters: q, rows: report.rows.length }, ip });
    return format === 'pdf' ? sendPdf(res, report) : sendXlsx(res, report);
  }

  @Get()
  @RequirePermission('reports.view')
  catalog() { return CATALOG; }

  @Get(':id')
  @RequirePermission('reports.view')
  async get(@Param('id') id: string, @Query() raw: Record<string, string>, @CurrentUser() u: AuthUser) {
    return this.svc.build(id, { ...parse(reportQuery, raw), scope: contractScope(u) });
  }

  @Get(':id/export')
  @RequirePermission('reports.export')
  async export(@Param('id') id: string, @Query() raw: Record<string, string>, @Res() res: Response, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    const { format, ...rest } = parse(reportQuery.extend({ format: z.enum(['xlsx', 'csv', 'pdf']) }), raw);
    const report = await this.svc.build(id, { ...rest, scope: contractScope(u) });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'export.report', entity: 'Report', entityId: id, meta: { format, filters: rest, rows: report.rows.length }, ip });
    if (format === 'csv') return sendCsv(res, report);
    if (format === 'pdf') return sendPdf(res, report);
    return sendXlsx(res, report);
  }
}
