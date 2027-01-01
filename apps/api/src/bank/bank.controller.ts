import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, ParseUUIDPipe, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { z } from 'zod';
import { CURRENCIES } from '@pf/shared';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, RequirePermission } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { BankService, LINE_LABEL } from './bank.service';
import { PayMatchService, type PayTarget } from '../payments/pay-match.service';
import { dec } from '@pf/shared';

@Controller('bank')
export class BankController {
  constructor(private bank: BankService, private prisma: PrismaService, private audit: AuditService, private payMatch: PayMatchService) {}

  @Get('statements')
  @RequirePermission('reconciliation.view')
  async list() {
    const sts = await this.prisma.bankStatement.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
    const counts = await this.prisma.bankLine.groupBy({ by: ['statementId', 'status'], where: { statementId: { in: sts.map((s) => s.id) } }, _count: true });
    return {
      items: sts.map((s) => ({
        id: s.id, filename: s.filename, accountNo: s.accountNo, currency: s.currency, createdAt: s.createdAt,
        periodFrom: s.periodFrom?.toISOString().slice(0, 10) ?? null, periodTo: s.periodTo?.toISOString().slice(0, 10) ?? null,
        counts: Object.fromEntries(counts.filter((c) => c.statementId === s.id).map((c) => [c.status, c._count])),
      })),
    };
  }

  @Post('statements')
  @RequirePermission('reconciliation.resolve')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 15 * 1024 * 1024, files: 1 } }))
  async upload(@CurrentUser() u: AuthUser, @UploadedFile() file: Express.Multer.File, @Body() body: Record<string, string>, @ClientIp() ip: string | null) {
    if (!file) throw new BadRequestException('Файл не передан');
    const { currency } = parse(z.object({ currency: z.enum(CURRENCIES).default('UZS') }), body ?? {});
    return this.bank.upload(u, file, currency, ip);
  }

  @Get('statements/:id')
  @RequirePermission('reconciliation.view')
  async get(@Param('id', ParseUUIDPipe) id: string, @Query() raw: Record<string, string>) {
    const q = parse(z.object({ status: z.string().max(20).optional() }), raw);
    const st = await this.prisma.bankStatement.findUnique({ where: { id } });
    if (!st) throw new NotFoundException('Выписка не найдена');
    const lines = await this.prisma.bankLine.findMany({ where: { statementId: id, ...(q.status ? { status: q.status } : {}) }, orderBy: { rowNumber: 'asc' } });
    const contracts = new Map((await this.prisma.contract.findMany({ where: { id: { in: lines.map((l) => l.contractId!).filter(Boolean) } }, select: { id: true, number: true, supplier: { select: { id: true, name: true } } } })).map((c) => [c.id, c]));
    const suppliers = new Map((await this.prisma.supplier.findMany({ where: { id: { in: lines.map((l) => l.supplierId!).filter(Boolean) } }, select: { id: true, name: true } })).map((s) => [s.id, s]));
    const suggest = await this.suggestions(lines);
    const sum = (st2: string) => lines.filter((l) => l.status === st2).reduce((a, l) => a + Number(l.amount), 0).toFixed(2);
    return {
      statement: { id: st.id, filename: st.filename, accountNo: st.accountNo, currency: st.currency, createdAt: st.createdAt, periodFrom: st.periodFrom?.toISOString().slice(0, 10) ?? null, periodTo: st.periodTo?.toISOString().slice(0, 10) ?? null },
      labels: LINE_LABEL,
      totals: Object.fromEntries(Object.keys(LINE_LABEL).map((k) => [k, { count: lines.filter((l) => l.status === k).length, amount: sum(k) }])),
      lines: lines.map((l) => ({
        id: l.id, rowNumber: l.rowNumber, date: l.date.toISOString().slice(0, 10), amount: l.amount.toFixed(2), currency: l.currency, counterparty: l.counterparty, inn: l.inn, purpose: l.purpose, docNo: l.docNo,
        status: l.status, matchKind: l.matchKind, paymentId: l.paymentId, sheetChangeId: l.sheetChangeId?.toString() ?? null, note: l.note,
        supplier: l.supplierId ? suppliers.get(l.supplierId) ?? null : null, contract: l.contractId ? contracts.get(l.contractId) ?? null : null,
        suggest: suggest.has(l.id) ? { requestId: (suggest.get(l.id) as PayTarget & { kind: 'request' }).requestId, contractNo: suggest.get(l.id)!.contractNo } : null,
      })),
      matched: suggest.size,
      missing: await this.bank.missingInBank(id),
    };
  }

  @Delete('statements/:id')
  @RequirePermission('reconciliation.resolve')
  async remove(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    const st = await this.prisma.bankStatement.findUnique({ where: { id } });
    if (!st) throw new NotFoundException('Выписка не найдена');
    // платежи, созданные по строкам, остаются (они живут своей жизнью: подтверждение, сторно)
    await this.prisma.bankStatement.delete({ where: { id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'bank.delete', entity: 'BankStatement', entityId: id, before: { filename: st.filename }, ip });
    return { ok: true };
  }

  @Post('lines/:id/contract')
  @RequirePermission('reconciliation.resolve')
  async setContract(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { contractId } = parse(z.object({ contractId: z.string().uuid() }).strict(), body);
    return this.bank.setContract(u, id, contractId, ip);
  }

  private note = (body: unknown) => parse(z.object({ note: z.string().trim().max(300).optional() }), body ?? {}).note;

  @Post('lines/:id/ignore')
  @RequirePermission('reconciliation.resolve')
  ignore(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) { return this.bank.resolve(u, id, 'ignore', this.note(body), ip); }

  @Post('lines/:id/accept')
  @RequirePermission('reconciliation.resolve')
  accept(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) { return this.bank.resolve(u, id, 'accept', this.note(body), ip); }

  @Post('lines/:id/reopen')
  @RequirePermission('reconciliation.resolve')
  reopen(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) { return this.bank.resolve(u, id, 'reopen', this.note(body), ip); }

  /**
   * Автосверка: строка «нет в учёте», поставщик найден по ИНН, и у него ровно одна согласованная заявка на ту же сумму
   * (и её не забрала другая строка выписки) — такую строку можно провести одной кнопкой.
   */
  private async suggestions(lines: { id: string; status: string; supplierId: string | null; amount: { toFixed(n: number): string }; currency: string }[]) {
    const out = new Map<string, PayTarget>(), taken = new Set<string>();
    for (const l of lines) {
      if (l.status !== 'UNMATCHED' || !l.supplierId) continue;
      const reqs = (await this.payMatch.targets(l.supplierId, l.amount.toFixed(2), l.currency)).filter((t) => t.kind === 'request' && !taken.has(t.requestId));
      if (reqs.length !== 1) continue;
      taken.add((reqs[0] as PayTarget & { kind: 'request' }).requestId);
      out.set(l.id, reqs[0]!);
    }
    return out;
  }

  /** «Провести все совпавшие»: по каждой такой строке — платёж датой выписки, заявка закрывается, строка — «создан платёж». */
  @Post('statements/:id/post-matched')
  @RequirePermission('reconciliation.resolve')
  async postMatched(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    if (!u.permissions.includes('payments.create')) throw new ForbiddenException('Нужно право «Создание платежей»');
    const lines = await this.prisma.bankLine.findMany({ where: { statementId: id, status: 'UNMATCHED' }, orderBy: { rowNumber: 'asc' } });
    const sug = await this.suggestions(lines);
    let posted = 0, approved = 0; const failed: string[] = [];
    let total = dec(0);
    for (const l of lines) {
      const t = sug.get(l.id);
      if (!t) continue;
      try {
        const res = await this.payMatch.post(u, t, { amount: l.amount.toFixed(2), date: l.date.toISOString().slice(0, 10), docNo: l.docNo, comment: `Банковская выписка${l.purpose ? `: ${l.purpose}` : ''}`, key: `bank:${l.fingerprint}`, via: 'bank' }, ip);
        await this.prisma.bankLine.update({ where: { id: l.id }, data: { status: 'CREATED', paymentId: res.payment.id, contractId: t.contractId, matchKind: 'request', note: res.approved ? 'проведено автосверкой: заявка закрыта, платёж подтверждён' : `проведено автосверкой: заявка закрыта, платёж ждёт подтверждения (${res.why})`, resolvedById: u.id, resolvedAt: new Date() } });
        posted++; if (res.approved) approved++; total = total.plus(l.amount.toString());
      } catch (e) { failed.push(`строка ${l.rowNumber}: ${(e as Error).message}`); }
    }
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'bank.post_matched', entity: 'BankStatement', entityId: id, meta: { posted, approved, total: total.toFixed(2), failed }, ip });
    return { posted, approved, pending: posted - approved, total: total.toFixed(2), failed };
  }

  @Post('lines/:id/payment')
  @RequirePermission('reconciliation.resolve')
  async createPayment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    if (!u.permissions.includes('payments.create')) throw new ForbiddenException('Нужно право «Создание платежей»');
    return this.bank.createPayment(u, id, ip);
  }
}
