import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Res, StreamableFile, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { Prisma } from '@prisma/client';
import { effectiveOrigin, supplierExactKey, textContains, supplierMatchKey, uniqueExecutors } from '@pf/shared';
import { AnalyticsService, todayIso } from '../analytics/analytics.service';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { CURRENCIES } from '@pf/shared';
import { DOC_TYPES } from '../common/documents';
import { DriveDocsService } from '../system/drive-docs.service';
import { MemosService } from '../memos/memos.service';
import { AmendmentsService } from './amendments.service';
import { DeliveryService } from './delivery.service';
import { storeBuffer } from '../common/documents';
import { CONTRACT_FILE_KINDS } from '../memos/memos.service';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, RequirePermission } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { contractDebt, netPaidMap, summarize } from '../common/metrics';
import { sendXlsx } from '../common/xlsx';
import { parse } from '../common/zod';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { fuzzyContractIds } from '../common/fuzzy-search';
import { assertContractVisible, scoped, seesAllContracts } from '../common/contract-scope';

const cfg = loadConfig();
const money2 = z.string().regex(/^\d{1,20}(\.\d{1,2})?$/, 'Сумма: число не более чем с 2 знаками после запятой');
/** «Договор №16 от 04.08.2026» → 2026-08-04 (дата в номере договора, как в таблице). */
export function dateFromNumber(n: string): string | undefined {
  const m = /от\s*(\d{1,2})[./](\d{1,2})[./](\d{4})/i.exec(n);
  if (!m) return undefined;
  const iso = `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  return Number.isNaN(Date.parse(iso)) || Number(m[2]) > 12 || Number(m[1]) > 31 ? undefined : iso;
}

const INLINE_MIME = new Set(['application/pdf', 'image/png', 'image/jpeg']);
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)), 'Некорректная дата');

const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  supplierId: z.string().uuid().optional(),
  project: z.string().trim().max(100).optional(),
  executor: z.string().trim().max(100).optional(),
  currency: z.enum(CURRENCIES).optional(),
  status: z.enum(['ACTIVE', 'ARCHIVED', 'ALL']).default('ACTIVE'),
  state: z.enum(['UNPAID', 'PARTIAL', 'PAID', 'OVERPAID', 'OPEN', 'CLOSED']).optional(), // OPEN = есть долг, CLOSED = долга нет (оплачено полностью)
  origin: z.enum(['LOCAL', 'FOREIGN', 'UNSET']).optional(), // по действующему значению: подтверждённое, а если его нет — предложенное; UNSET — определить нельзя
  sort: z.enum(['number', 'supplier', 'project', 'amount', 'debt', 'debtUsd', 'date', 'created']).default('created'),
  dir: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
});


type ContractWithRels = Prisma.ContractGetPayload<{ include: { supplier: { select: { id: true; name: true } }; plans: { select: { amount: true } } } }>;

@Controller('contracts')
export class ContractsController {
  constructor(private prisma: PrismaService, private audit: AuditService, private driveDocs: DriveDocsService, private memos: MemosService, private analytics: AnalyticsService, private amendments: AmendmentsService, private deliveries: DeliveryService) {}

  /** Происхождение: подтверждённое значение и предложение системы (признак — в shared/origin.ts). */
  private originInfo(c: { origin: 'LOCAL' | 'FOREIGN' | null; currency: string; supplier: { name: string; taxId?: string | null } }) {
    const e = effectiveOrigin({ origin: c.origin, currency: c.currency, supplierName: c.supplier.name, supplierTaxId: c.supplier.taxId });
    return { originSuggested: e.suggested, originEffective: e.value };
  }

  /**
   * Страховка: если пользователь без права «Видит все договоры» ставит исполнителя на чужой договор (сейчас он такой не видит),
   * договор закрепляется за ним, чтобы не пропасть из его списка.
   */
  private claim(u: AuthUser, c: { createdById: string | null }, executor: string | null | undefined): { createdById?: string } {
    return !seesAllContracts(u) && executor && c.createdById !== u.id ? { createdById: u.id } : {};
  }

  private view(c: ContractWithRels, newPaid?: Prisma.Decimal | null) {
    const d = contractDebt({ ...c, newPaid });
    const planned = c.plans.reduce((a, p) => a.plus(p.amount), new Prisma.Decimal(0));
    return {
      id: c.id, number: c.number, project: c.project, goods: c.goods, contractDate: c.contractDate?.toISOString().slice(0, 10) ?? null,
      supplier: c.supplier, currency: c.currency, amount: c.amount.toFixed(2), openingPaid: c.openingPaid.toFixed(2), newPaid: (newPaid ?? new Prisma.Decimal(0)).toFixed(2), paid: d.totalPaid.toFixed(2),
      debt: d.debt.toFixed(2), overpaid: d.overpaid.toFixed(2), state: d.state, planned: planned.toFixed(2), planCount: c.plans.length, executor: c.executor, status: c.status, createdAt: c.createdAt,
      origin: c.origin, ...this.originInfo(c),
    };
  }

  private async query(q: z.infer<typeof listQuery>, u: AuthUser) {
    const where: Prisma.ContractWhereInput = scoped(u, {
      ...(q.status !== 'ALL' ? { status: q.status } : {}), supplierId: q.supplierId, currency: q.currency,
    });
    let all = await this.prisma.contract.findMany({ where, include: { supplier: { select: { id: true, name: true, taxId: true } }, plans: { select: { amount: true } } } });
    // Проект и исполнитель — тоже в любой раскладке/алфавите
    if (q.project) all = all.filter((c) => textContains(q.project!, c.project));
    if (q.executor) all = all.filter((c) => textContains(q.executor!, c.executor));
    // Поиск «как угодно»: Шариф стил = Sharif Steel = Ырфкша Ыеууд = Ifhba cnbk (см. @pf/shared fuzzy)
    if (q.q) { const ids = new Set(await fuzzyContractIds(this.prisma, q.q, where)); all = all.filter((c) => ids.has(c.id)); }
    const net = await netPaidMap(this.prisma, all.map((c) => c.id));
    // Долг в USD (по подтверждённым курсам на сегодня) — для сортировки «сначала крупный долг» по всем валютам сразу
    const book = await this.analytics.book(), set = book.asOf(todayIso());
    const debtUsd = (cur: string, debt: string) => { const u = book.toUsd(debt, cur as (typeof CURRENCIES)[number], set).usd; return u ? Number(u.toString()) : null; };
    let rows = all.map((c) => { const v = this.view(c, net.get(c.id) ?? null); const du = debtUsd(c.currency, v.debt); return { raw: c, net: net.get(c.id) ?? null, v: { ...v, debtUsd: du === null ? null : du.toFixed(2) } }; });
    if (q.origin) rows = rows.filter((r) => (q.origin === 'UNSET' ? r.v.originEffective === null : r.v.originEffective === q.origin));
    // Счётчики для переключателя «Все / Оплачено полностью / Частичная оплата / Долг» — до фильтра по состоянию
    const counts = { all: rows.length, paid: rows.filter((r) => Number(r.v.debt) === 0).length, open: rows.filter((r) => Number(r.v.debt) > 0).length };
    if (q.state) rows = rows.filter((r) => (q.state === 'OPEN' ? Number(r.v.debt) > 0 : q.state === 'CLOSED' ? Number(r.v.debt) === 0 : r.v.state === q.state));
    const key: Record<string, (r: (typeof rows)[number]) => string | number> = {
      number: (r) => r.v.number ?? '', supplier: (r) => r.v.supplier.name, project: (r) => r.v.project ?? '', amount: (r) => Number(r.v.amount), debt: (r) => Number(r.v.debt),
      date: (r) => r.v.contractDate ?? '', created: (r) => r.raw.createdAt.getTime(), debtUsd: (r) => Number(r.v.debtUsd ?? 0),
    };
    const k = key[q.sort], m = q.dir === 'asc' ? 1 : -1;
    rows.sort((a, b) => { const x = k(a), y = k(b); return (typeof x === 'number' ? x - (y as number) : String(x).localeCompare(String(y), 'ru')) * m; });
    return Object.assign(rows, { counts });
  }

  @Get()
  @RequirePermission('contracts.view')
  async list(@Query() raw: Record<string, string>, @CurrentUser() u: AuthUser) {
    const q = parse(listQuery, raw);
    const rows = await this.query(q, u);
    const start = (q.page - 1) * q.pageSize;
    const page = rows.slice(start, start + q.pageSize);
    // Тем, кто видит все договоры, — кто завёл договор (менеджер на сайте/в Telegram; пусто — импорт или Google Таблица)
    const authors = seesAllContracts(u) ? new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(page.map((r) => r.raw.createdById).filter(Boolean) as string[])] } }, select: { id: true, name: true } })).map((x) => [x.id, x])) : null;
    return {
      total: rows.length, page: q.page, pageSize: q.pageSize, counts: rows.counts,
      totals: summarize(rows.map((r) => ({ currency: r.raw.currency, amount: r.raw.amount, openingPaid: r.raw.openingPaid, newPaid: r.net, planned: r.v.planned }))),
      items: page.map((r) => (authors ? { ...r.v, createdBy: r.raw.createdById ? authors.get(r.raw.createdById) ?? null : null } : r.v)),
    };
  }

  @Get('export')
  @RequirePermission('reports.export')
  async export(@Query() raw: Record<string, string>, @Res() res: Response, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    const q = parse(listQuery, raw);
    const rows = await this.query(q, u);
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'export.contracts', entity: 'Contract', meta: { filters: q, rows: rows.length }, ip });
    const totals = summarize(rows.map((r) => ({ currency: r.raw.currency, amount: r.raw.amount, openingPaid: r.raw.openingPaid, newPaid: r.net, planned: r.v.planned })));
    await sendXlsx(res, 'Договоры.xlsx', 'Договоры', [
      { header: 'Договор', key: 'number', width: 44 }, { header: 'Дата', key: 'date', width: 12 }, { header: 'Контрагент', key: 'supplier', width: 40 }, { header: 'Проект', key: 'project', width: 26 },
      { header: 'Товар', key: 'goods', width: 30 }, { header: 'Валюта', key: 'currency', width: 9 }, { header: 'Сумма', key: 'amount', width: 18, type: 'money' },
      { header: 'Оплачено', key: 'paid', width: 18, type: 'money' }, { header: 'Долг', key: 'debt', width: 18, type: 'money' }, { header: 'Переплата', key: 'overpaid', width: 16, type: 'money' },
      { header: 'План', key: 'planned', width: 18, type: 'money' }, { header: 'Исполнитель', key: 'executor', width: 18 }, { header: 'Статус', key: 'status', width: 12 },
    ], rows.map(({ v }) => ({ number: v.number, date: v.contractDate ? new Date(v.contractDate) : null, supplier: v.supplier.name, project: v.project, goods: v.goods, currency: v.currency, amount: v.amount, paid: v.paid, debt: v.debt, overpaid: v.overpaid, planned: v.planned, executor: v.executor, status: v.status === 'ACTIVE' ? 'Активен' : 'Архив' })),
    totals.map((t) => ({ number: 'ИТОГО по валюте', currency: t.currency, amount: t.amount, paid: t.paid, debt: t.debt, overpaid: t.overpaid, planned: t.planned })));
  }

  /** Кому можно назначить договор: активные сотрудники (для тех, кто видит все договоры). */
  @Get('owners')
  @RequirePermission('contracts.all')
  async owners() {
    const users = await this.prisma.user.findMany({ where: { isActive: true }, select: { id: true, name: true, role: true, customRole: { select: { name: true } } }, orderBy: { name: 'asc' } });
    return users.map((x) => ({ id: x.id, name: x.name, role: x.customRole?.name ?? x.role }));
  }

  @Get('facets')
  @RequirePermission('contracts.view')
  async facets(@CurrentUser() u: AuthUser) {
    const ex = await this.prisma.contract.findMany({ where: scoped(u, { executor: { not: null } }), select: { executor: true } });
    return { executors: uniqueExecutors(ex.map((e) => e.executor)) }; // «Миракмал» и «Миракмал.» — один человек
  }

  @Post()
  @RequirePermission('contracts.manage')
  async create(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { supplierName, ...d } = parse(z.object({
      supplierId: z.string().uuid().optional(), supplierName: z.string().trim().min(2).max(300).optional(),
      number: z.string().trim().min(1).max(300), contractDate: dateStr.optional(), project: z.string().trim().max(300).optional(),
      goods: z.string().trim().max(500).optional(), amount: money2, currency: z.enum(CURRENCIES), openingPaid: money2.default('0'),
      executor: z.string().trim().max(100).optional(), notes: z.string().trim().max(4000).optional(),
    }).refine((x) => !!x.supplierId !== !!x.supplierName, 'Укажите контрагента'), body);
    if (new Prisma.Decimal(d.openingPaid).gt(d.amount)) throw new BadRequestException('Оплачено не может быть больше суммы договора; переплату вносите через платежи');
    // Контрагент по названию: существующий (по названию или псевдониму, без учёта кавычек и формы) или новый
    const supplierId = d.supplierId ?? (await this.supplierByName(supplierName!, u, ip));
    const sup = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!sup || sup.status !== 'ACTIVE') throw new BadRequestException('Поставщик не найден или архивирован');
    // «Договор №16 от 04.08.2026» — дата берётся из номера, если отдельно не указана
    const contractDate = d.contractDate ?? dateFromNumber(d.number);
    const c = await this.prisma.contract.create({
      data: { ...d, supplierId, contractDate: contractDate ? new Date(contractDate) : null, identityKey: `manual:${randomUUID()}`, createdById: u.id },
    });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.create', entity: 'Contract', entityId: c.id, after: c, ip });
    return { id: c.id };
  }

  private async supplierByName(name: string, u: AuthUser, ip: string | null) {
    const k = supplierMatchKey(name);
    const all = await this.prisma.supplier.findMany({ where: { status: 'ACTIVE' }, select: { id: true, name: true, aliases: { select: { alias: true } } } });
    const hit = all.find((s) => supplierMatchKey(s.name) === k || s.aliases.some((a) => supplierMatchKey(a.alias) === k));
    if (hit) return hit.id;
    const sup = await this.prisma.supplier.create({ data: { name, aliases: { create: { alias: name, exactKey: supplierExactKey(name), source: 'MANUAL' } } } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'supplier.create', entity: 'Supplier', entityId: sup.id, after: sup, meta: { via: 'contract-form' }, ip });
    return sup.id;
  }

  @Get(':id')
  @RequirePermission('contracts.view')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    const c = await this.prisma.contract.findFirst({
      where: scoped(u, { id }),
      include: { supplier: { select: { id: true, name: true, taxId: true } }, plans: { orderBy: [{ year: 'asc' }, { month: 'asc' }, { week: 'asc' }] }, documents: { where: { deletedAt: null }, orderBy: { createdAt: 'desc' } }, createdBy: { select: { id: true, name: true } } },
    });
    if (!c) throw new NotFoundException('Договор не найден');
    const [history, tasks] = await Promise.all([
      this.prisma.auditLog.findMany({ where: { entity: 'Contract', entityId: id }, orderBy: { id: 'desc' }, take: 100 }),
      this.prisma.reconciliationTask.findMany({ where: { contractId: id }, orderBy: { createdAt: 'desc' } }),
    ]);
    const net = (await netPaidMap(this.prisma, [id])).get(id) ?? null;
    const d = contractDebt({ ...c, newPaid: net });
    return {
      ...this.view(c, net),
      createdBy: c.createdBy, mine: c.createdById === u.id, seesAll: seesAllContracts(u),
      notes: c.notes, sourcePaid: c.sourcePaid?.toFixed(2) ?? null, sourceBatchId: c.sourceBatchId, sourceRow: c.sourceRow, identityKey: c.identityKey,
      debtDetails: { contractAmount: d.contractAmount.toFixed(2), openingPaid: d.openingPaid.toFixed(2), newApprovedPaid: d.newApprovedPaid.toFixed(2), totalPaid: d.totalPaid.toFixed(2) },
      payments: (await this.prisma.payment.findMany({ where: { contractId: id }, orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }] })).map((p) => ({ id: p.id, paymentDate: p.paymentDate.toISOString().slice(0, 10), amount: p.amount.toFixed(2), currency: p.currency, kind: p.kind, status: p.status, signedAmount: p.signedAmount?.toFixed(2) ?? null, transactionNo: p.transactionNo, bankDocument: p.bankDocument, reflectedInOpening: p.reflectedInOpening })),
      plans: c.plans.map((p) => ({ id: p.id, year: p.year, month: p.month, week: p.week, amount: p.amount.toFixed(2), currency: p.currency, source: p.source, note: p.note })),
      documents: c.documents.map((x) => ({ id: x.id, filename: x.filename, mime: x.mime, size: x.size, createdAt: x.createdAt, uploadedById: x.uploadedById, driveUrl: x.driveFileId ? DriveDocsService.url(x.driveFileId) : null })),
      driveConnected: await this.driveDocs.connected(), sheet: await this.memos.sheetRow(c).catch(() => null),
      reconciliation: tasks, history: history.map((h) => ({ ...h, id: h.id.toString() })),
      delivery: { deliveredAt: c.deliveredAt, note: c.deliveryNote, by: c.deliveredById ? (await this.prisma.user.findUnique({ where: { id: c.deliveredById }, select: { name: true } }))?.name ?? null : null,
        firstPaidAt: (await this.prisma.payment.findFirst({ where: { contractId: id, status: 'APPROVED', kind: 'PAYMENT' }, orderBy: { paymentDate: 'asc' }, select: { paymentDate: true } }))?.paymentDate.toISOString().slice(0, 10) ?? null },
    };
  }

  /** Поставка: «Товар получен» (с пометкой) или снять отметку. После оплаты без отметки менеджеру приходят напоминания. */
  @Post(':id/delivery')
  @RequirePermission('contracts.manage')
  async delivery(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    const d = parse(z.object({ delivered: z.boolean(), note: z.string().trim().max(300).optional() }).strict(), body);
    await assertContractVisible(this.prisma, u, id);
    const before = await this.prisma.contract.findUniqueOrThrow({ where: { id }, select: { deliveredAt: true, deliveryNote: true } });
    const c = await this.prisma.contract.update({ where: { id }, data: d.delivered ? { deliveredAt: new Date(), deliveredById: u.id, deliveryNote: d.note || null } : { deliveredAt: null, deliveredById: null, deliveryNote: null } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.delivery', entity: 'Contract', entityId: id, before, after: { delivered: d.delivered, note: d.note ?? null }, ip });
    return { deliveredAt: c.deliveredAt, note: c.deliveryNote };
  }

  /** «Товар получен» по накладной (PDF, Word, фото): дата накладной — дата поставки, файл — в «Документы» договора. */
  @Post(':id/delivery/invoice')
  @RequirePermission('contracts.manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024, files: 1 } }))
  async deliveryInvoice(@Param('id', ParseUUIDPipe) id: string, @UploadedFile() file: Express.Multer.File, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    if (!file) throw new BadRequestException('Файл не передан');
    await assertContractVisible(this.prisma, u, id);
    const name = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const kind = CONTRACT_FILE_KINDS[name.split('.').pop()?.toLowerCase() ?? ''];
    if (!kind) throw new BadRequestException('Накладная — PDF, Word (.docx) или фото (JPG/PNG)');
    const stored = await storeBuffer(file.buffer, name, cfg.UPLOAD_DIR);
    const r = await this.deliveries.read(file.buffer, kind, stored.mime);
    if (!r.invoice) throw new BadRequestException(r.warning ?? 'Не удалось прочитать накладную');
    const c = await this.prisma.contract.findUniqueOrThrow({ where: { id }, select: { supplier: { select: { taxId: true, name: true } } } });
    if (r.invoice.supplierInn && c.supplier.taxId && r.invoice.supplierInn !== c.supplier.taxId)
      throw new BadRequestException(`Накладная другого поставщика (ИНН ${r.invoice.supplierInn}), а договор — с ${c.supplier.name} (ИНН ${c.supplier.taxId})`);
    const m = await this.deliveries.mark(u, id, r.invoice, stored, 'web', ip);
    return { date: m.date, note: m.note, invoice: r.invoice, warning: r.invoice.date ? null : 'Дата в накладной не найдена — поставлена сегодняшняя' };
  }

  /** Редактирование. «Оплачено» не редактируется (меняется только сверкой/платежами). Сумма и валюта — с обязательной причиной. */
  @Patch(':id')
  @RequirePermission('contracts.manage')
  async update(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({
      supplierId: z.string().uuid().optional(), number: z.string().trim().min(1).max(300).optional(), contractDate: dateStr.nullable().optional(), project: z.string().trim().max(300).nullable().optional(),
      goods: z.string().trim().max(500).nullable().optional(), executor: z.string().trim().max(100).nullable().optional(), notes: z.string().trim().max(4000).nullable().optional(),
      amount: money2.optional(), currency: z.enum(CURRENCIES).optional(), openingPaid: money2.optional(), reason: z.string().trim().min(3).max(500).optional(),
      origin: z.enum(['LOCAL', 'FOREIGN']).nullable().optional(),
    }).strict(), body);
    const before = await this.prisma.contract.findFirst({ where: scoped(u, { id }) });
    if (!before) throw new NotFoundException('Договор не найден');
    if (before.status === 'ARCHIVED') throw new BadRequestException('Договор в архиве: сначала восстановите его');
    const financial = (d.amount !== undefined && !before.amount.equals(d.amount)) || (d.currency !== undefined && d.currency !== before.currency) || (d.openingPaid !== undefined && !before.openingPaid.equals(d.openingPaid));
    if (financial && !d.reason) throw new BadRequestException('Для изменения суммы, оплаченного или валюты укажите причину');
    if (new Prisma.Decimal(d.openingPaid ?? before.openingPaid).gt(d.amount ?? before.amount)) throw new BadRequestException('Сумма договора не может быть меньше оплаченной');
    if (d.supplierId) {
      const s = await this.prisma.supplier.findUnique({ where: { id: d.supplierId } });
      if (!s || s.status !== 'ACTIVE') throw new BadRequestException('Поставщик не найден или архивирован');
    }
    const { reason, contractDate, ...rest } = d;
    const claim = d.executor !== undefined ? this.claim(u, before, d.executor) : {};
    const after = await this.prisma.contract.update({ where: { id }, data: { ...rest, ...claim, ...(contractDate !== undefined ? { contractDate: contractDate ? new Date(contractDate) : null } : {}) } });
    await this.audit.log({
      userId: u.id, userEmail: u.email, action: financial ? 'contract.update_financial' : 'contract.update', entity: 'Contract', entityId: id, before, after, ip,
      meta: { reason: reason ?? null, divergesFromSource: financial && !!before.sourceBatchId },
    });
    return { id };
  }

  /**
   * Массовые действия над выбранными договорами: архив, восстановление, смена исполнителя.
   * Права проверяются как для одиночных операций; каждое изменение пишется в аудит отдельной записью (с пометкой bulk).
   * Суммы, валюта и платежи массово не меняются.
   */
  @Post('bulk')
  @RequirePermission('contracts.view')
  async bulk(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({
      action: z.enum(['archive', 'restore', 'executor', 'origin', 'origin-accept', 'owner', 'delete']),
      ids: z.array(z.string().uuid()).min(1, 'Выберите хотя бы один договор').max(500, 'Не больше 500 договоров за раз'),
      executor: z.string().trim().max(100).nullable().optional(),
      origin: z.enum(['LOCAL', 'FOREIGN']).nullable().optional(),
      ownerId: z.string().uuid().nullable().optional(),
    }).strict(), body);
    const need = d.action === 'delete' ? 'contracts.delete' : d.action === 'archive' || d.action === 'restore' ? 'contracts.archive' : 'contracts.manage';
    if (!u.permissions.includes(need)) throw new ForbiddenException('Недостаточно прав для этого действия');
    // Назначить договор сотруднику (он увидит его у себя) — только тем, кто сам видит все договоры
    if (d.action === 'owner') {
      if (!seesAllContracts(u)) throw new ForbiddenException('Назначать договоры сотрудникам может только тот, кто видит все договоры');
      if (d.ownerId === undefined) throw new BadRequestException('Укажите сотрудника (или пустое значение, чтобы снять назначение)');
      if (d.ownerId && !(await this.prisma.user.count({ where: { id: d.ownerId, isActive: true } }))) throw new BadRequestException('Сотрудник не найден или отключён');
    }
    if (d.action === 'executor' && d.executor === undefined) throw new BadRequestException('Укажите исполнителя (или пустое значение, чтобы очистить)');
    const ids = [...new Set(d.ids)];
    if (d.action === 'origin' && d.origin === undefined) throw new BadRequestException('Укажите значение: местный, зарубежный или пусто (сбросить)');
    const rows = await this.prisma.contract.findMany({ where: scoped(u, { id: { in: ids } }), include: { supplier: { select: { name: true, taxId: true } } } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    let updated = 0, skipped = 0;
    const blocked: { id: string; number: string | null; reason: string }[] = [];
    for (const id of ids) {
      const c = byId.get(id);
      if (!c) { skipped++; continue; }
      if (d.action === 'delete') {
        // Безвозвратно — только договоры без платежей и согласованных заявок; остальные пропускаются с причиной
        const info = await this.deleteInfo(id);
        if (info.blockers.length) { blocked.push({ id, number: c.number, reason: info.blockers.join('; ') }); skipped++; continue; }
        await this.purge(u, id, info, ip, true);
        updated++;
        continue;
      }
      if (d.action === 'origin' || d.action === 'origin-accept') {
        // «Принять предложения»: только там, где значение ещё не подтверждено и предложение есть
        const next = d.action === 'origin' ? (d.origin ?? null) : (c.origin ? null : this.originInfo(c).originSuggested);
        if (next === null && d.action === 'origin-accept') { skipped++; continue; }
        if (c.origin === next) { skipped++; continue; }
        await this.prisma.contract.update({ where: { id }, data: { origin: next } });
        await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.update', entity: 'Contract', entityId: id, before: { origin: c.origin }, after: { origin: next }, meta: { bulk: true, acceptedSuggestion: d.action === 'origin-accept' }, ip });
      } else if (d.action === 'owner') {
        const next = d.ownerId ?? null;
        if (c.createdById === next) { skipped++; continue; }
        await this.prisma.contract.update({ where: { id }, data: { createdById: next } });
        await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.owner', entity: 'Contract', entityId: id, before: { createdById: c.createdById }, after: { createdById: next }, meta: { bulk: ids.length > 1 }, ip });
      } else if (d.action === 'executor') {
        const next = d.executor ? d.executor : null;
        if (c.status === 'ARCHIVED' || (c.executor ?? null) === next) { skipped++; continue; }
        const claim = this.claim(u, c, next);
        await this.prisma.contract.update({ where: { id }, data: { executor: next, ...claim } });
        await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.update', entity: 'Contract', entityId: id, before: { executor: c.executor, createdById: c.createdById }, after: { executor: next, ...claim }, meta: { bulk: true }, ip });
      } else {
        const status = d.action === 'archive' ? 'ARCHIVED' : 'ACTIVE';
        if (c.status === status) { skipped++; continue; }
        await this.prisma.contract.update({ where: { id }, data: { status } });
        await this.audit.log({ userId: u.id, userEmail: u.email, action: status === 'ARCHIVED' ? 'contract.archive' : 'contract.restore', entity: 'Contract', entityId: id, before: { status: c.status }, after: { status }, meta: { bulk: true }, ip });
      }
      updated++;
    }
    return { updated, skipped, ...(d.action === 'delete' ? { blocked } : {}) };
  }

  /** Можно ли удалить договор и что удалится вместе с ним (для окна подтверждения). */
  @Get(':id/delete-check')
  @RequirePermission('contracts.delete')
  async deleteCheck(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    await assertContractVisible(this.prisma, u, id);
    return this.deleteInfo(id);
  }

  /**
   * Безвозвратное удаление договора (ошибочный, дубль). Нельзя, если есть платежи (деньги — только архив),
   * согласованные/оплаченные заявки или записка, где есть и другие договоры. Вместе с договором удаляются его
   * план, заявки, служебные записки и записи о документах; ссылки сверки, банковских строк и изменений таблицы обнуляются.
   */
  @Delete(':id')
  @RequirePermission('contracts.delete')
  async remove(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    await assertContractVisible(this.prisma, u, id);
    const info = await this.deleteInfo(id);
    if (info.blockers.length) throw new ConflictException(`Удалить нельзя: ${info.blockers.join('; ')}. Отправьте договор в архив.`);
    await this.purge(u, id, info, ip);
    return { ok: true };
  }

  /** Удаление договора без проверок (их делает вызывающий): записки, заявки, документы; ссылки обнуляются; запись в журнал. */
  private async purge(u: AuthUser, id: string, info: Awaited<ReturnType<ContractsController['deleteInfo']>>, ip: string | null, bulk = false) {
    const before = await this.prisma.contract.findUniqueOrThrow({ where: { id } });
    await this.prisma.$transaction(async (tx) => {
      await tx.paymentMemo.deleteMany({ where: { contractId: id } });
      await tx.paymentRequest.deleteMany({ where: { contractId: id } });
      await tx.contractDocument.deleteMany({ where: { contractId: id } });
      await tx.reconciliationTask.updateMany({ where: { contractId: id }, data: { contractId: null } });
      await tx.sheetChange.updateMany({ where: { contractId: id }, data: { contractId: null } });
      await tx.bankLine.updateMany({ where: { contractId: id }, data: { contractId: null } });
      await tx.contract.delete({ where: { id } });   // план удаляется каскадом
    });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.delete', entity: 'Contract', entityId: id, before, meta: { memos: info.memos, requests: info.requests, documents: info.documents, ...(bulk ? { bulk: true } : {}) }, ip });
  }

  private async deleteInfo(id: string) {
    const c = await this.prisma.contract.findUnique({ where: { id }, select: { id: true, number: true, sourceBatchId: true, sourceRow: true } });
    if (!c) throw new NotFoundException('Договор не найден');
    const [payments, requests, memos, lines, documents] = await Promise.all([
      this.prisma.payment.count({ where: { contractId: id } }),
      this.prisma.paymentRequest.findMany({ where: { contractId: id }, select: { status: true } }),
      this.prisma.paymentMemo.findMany({ where: { contractId: id }, select: { number: true, _count: { select: { lines: true } } } }),
      this.prisma.paymentMemoLine.findMany({ where: { contractId: id }, select: { memo: { select: { number: true } } } }),
      this.prisma.contractDocument.count({ where: { contractId: id, deletedAt: null } }),
    ]);
    const blockers: string[] = [];
    if (payments) blockers.push(`по договору есть платежи (${payments})`);
    const decided = requests.filter((r) => r.status === 'APPROVED' || r.status === 'PAID').length;
    if (decided) blockers.push(`есть согласованные или оплаченные заявки на оплату (${decided})`);
    for (const m of memos) if (m._count.lines) blockers.push(`записка ${m.number} включает и другие договоры`);
    for (const l of lines) blockers.push(`договор входит в записку ${l.memo.number} вместе с другими договорами`);
    return { number: c.number, blockers, memos: memos.map((m) => m.number), requests: requests.length, documents, fromSheet: !!c.sourceBatchId, sourceRow: c.sourceRow };
  }

  @Post(':id/archive')
  @RequirePermission('contracts.archive')
  async archive(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    return this.setStatus(u, id, 'ARCHIVED', ip);
  }

  @Post(':id/restore')
  @RequirePermission('contracts.archive')
  async restore(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    return this.setStatus(u, id, 'ACTIVE', ip);
  }

  private async setStatus(u: AuthUser, id: string, status: 'ACTIVE' | 'ARCHIVED', ip: string | null) {
    const before = await this.prisma.contract.findFirst({ where: scoped(u, { id }) });
    if (!before) throw new NotFoundException('Договор не найден');
    if (before.status === status) return { id, status };
    await this.prisma.contract.update({ where: { id }, data: { status } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: status === 'ARCHIVED' ? 'contract.archive' : 'contract.restore', entity: 'Contract', entityId: id, before: { status: before.status }, after: { status }, ip });
    return { id, status };
  }

  // ---- Документы ----

  @Post(':id/documents')
  @RequirePermission('contracts.manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024, files: 1 } }))
  async upload(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @UploadedFile() file: Express.Multer.File, @ClientIp() ip: string | null) {
    if (!file) throw new BadRequestException('Файл не передан');
    if (!(await this.prisma.contract.findFirst({ where: scoped(u, { id }), select: { id: true } }))) throw new NotFoundException('Договор не найден');
    const filename = Buffer.from(file.originalname, 'latin1').toString('utf8').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 200);
    const ext = filename.split('.').pop()!.toLowerCase();
    const type = DOC_TYPES[ext];
    if (!type) throw new BadRequestException('Допустимые форматы: PDF, PNG, JPG, DOCX, XLSX');
    if (!type.magic(file.buffer)) throw new BadRequestException('Содержимое файла не соответствует расширению');
    const dir = join(cfg.UPLOAD_DIR, 'docs');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${randomUUID()}.${ext}`);
    await writeFile(path, file.buffer);
    const doc = await this.prisma.contractDocument.create({ data: { contractId: id, filename, mime: type.mime, size: file.size, sha256: createHash('sha256').update(file.buffer).digest('hex'), path, uploadedById: u.id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.document_add', entity: 'Contract', entityId: id, after: { documentId: doc.id, filename, size: file.size, sha256: doc.sha256 }, ip });
    this.driveDocs.push(doc.id);   // копия в Google Drive — в фоне
    return { id: doc.id, filename, size: doc.size };
  }

  @Get(':id/documents/:docId')
  @RequirePermission('contracts.view')
  async download(@Param('id', ParseUUIDPipe) id: string, @Param('docId', ParseUUIDPipe) docId: string, @Query('view') view: string | undefined, @Res({ passthrough: true }) res: Response, @CurrentUser() u: AuthUser) {
    await assertContractVisible(this.prisma, u, id, 'Документ не найден');
    const doc = await this.prisma.contractDocument.findFirst({ where: { id: docId, contractId: id, deletedAt: null } });
    if (!doc) throw new NotFoundException('Документ не найден');
    // Просмотр в браузере (?view=1) — только PDF и картинки; остальное и по умолчанию — как вложение.
    // Файл пользователя изолирован: фиксированный тип, nosniff, CSP — скрипты в контексте приложения не выполняются.
    const inline = view === '1' && INLINE_MIME.has(doc.mime);
    res.setHeader('Content-Type', doc.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Картинка открывается в изолированном контексте; PDF показывает встроенный просмотрщик браузера (с sandbox Chrome его не открывает)
    if (inline && doc.mime !== 'application/pdf') res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="document"; filename*=UTF-8''${encodeURIComponent(doc.filename)}`);
    return new StreamableFile(createReadStream(resolve(doc.path)));
  }

  @Delete(':id/documents/:docId')
  @RequirePermission('contracts.manage')
  async removeDoc(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('docId', ParseUUIDPipe) docId: string, @ClientIp() ip: string | null) {
    await assertContractVisible(this.prisma, u, id, 'Документ не найден');
    const doc = await this.prisma.contractDocument.findFirst({ where: { id: docId, contractId: id, deletedAt: null } });
    if (!doc) throw new NotFoundException('Документ не найден');
    await this.prisma.contractDocument.update({ where: { id: docId }, data: { deletedAt: new Date(), deletedById: u.id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.document_remove', entity: 'Contract', entityId: id, before: { documentId: docId, filename: doc.filename, sha256: doc.sha256 }, ip });
    return { ok: true };
  }
  /** Доп. соглашения договора (и спецификации): цепочка изменений суммы. */
  @Get(':id/amendments')
  @RequirePermission('contracts.view')
  async listAmendments(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await assertContractVisible(this.prisma, u, id);
    return { items: await this.amendments.list(id) };
  }

  /** Добавить доп. соглашение: новая сумма (или изменение +/−) вступает в силу сразу. */
  @Post(':id/amendments')
  @RequirePermission('contracts.manage')
  async addAmendment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({
      number: z.string().trim().max(100).nullable().optional(), date: dateStr.nullable().optional(),
      amount: money2.nullable().optional(), delta: z.string().regex(/^[+-]?\d{1,20}(\.\d{1,2})?$/, 'Изменение суммы: число со знаком + или −').nullable().optional(),
      note: z.string().trim().max(1000).nullable().optional(), documentId: z.string().uuid().nullable().optional(),
      paymentTerms: z.array(z.object({ percent: z.number().positive().max(100), label: z.string().trim().max(200).nullable() })).max(20).nullable().optional(),
      confirmOverpaid: z.boolean().optional(),
    }).strict(), body);
    await assertContractVisible(this.prisma, u, id);
    return this.amendments.add(id, d, u, ip);
  }

  @Delete(':id/amendments/:aid')
  @RequirePermission('contracts.manage')
  async cancelAmendment(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('aid', ParseUUIDPipe) aid: string, @ClientIp() ip: string | null) {
    await assertContractVisible(this.prisma, u, id);
    return this.amendments.cancel(id, aid, u, ip);
  }
}
