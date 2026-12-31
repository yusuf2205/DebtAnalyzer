import { requestCoverage } from '../common/request-coverage';
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { CURRENCIES, dec, money, type CurrencyCode, type Dec } from '@pf/shared';
import { AnalyticsService, todayIso } from '../analytics/analytics.service';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, RequirePermission } from '../auth/decorators';
import { scoped } from '../common/contract-scope';
import { contractDebt, netPaidMap } from '../common/metrics';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { MemoNotifyService } from '../memos/memo-notify.service';
import { PeriodService } from '../period/period.service';

const money2 = z.string().regex(/^\d{1,20}(\.\d{1,2})?$/, 'Сумма: число не более чем с 2 знаками после запятой').refine((s) => Number(s) > 0, 'Сумма должна быть больше нуля');
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)), 'Некорректная дата');
const STATUSES = ['REQUESTED', 'APPROVED', 'REJECTED', 'PAID', 'CANCELLED'] as const;
const addDays = (iso: string, n: number) => new Date(new Date(`${iso}T00:00:00Z`).getTime() + n * 86400_000).toISOString().slice(0, 10);
const include = { contract: { select: { id: true, number: true, currency: true, amount: true, openingPaid: true, status: true, supplier: { select: { id: true, name: true } } } } } satisfies Prisma.PaymentRequestInclude;
type Full = Prisma.PaymentRequestGetPayload<{ include: typeof include }>;

/**
 * Заявки на оплату и платёжный календарь: менеджер просит оплатить сумму по договору к дате, финансист согласует,
 * после оплаты заявка связывается с платежом (или отмечается оплаченной через таблицу/банк). Видно, сколько денег
 * нужно на каждый день вперёд. На задолженность влияет только подтверждённый платёж: «Оплачено» без выбранного платежа
 * само создаёт платёж на сумму заявки (подтверждённый сразу, если это можно, иначе — ждёт подтверждения в «Платежах»).
 */
@Controller('payment-requests')
export class RequestsController {
  constructor(private prisma: PrismaService, private audit: AuditService, private analytics: AnalyticsService, private memoNotify: MemoNotifyService, private period: PeriodService) {}

  private async view(items: Full[]) {
    const ids = [...new Set(items.flatMap((r) => [r.createdById, r.decidedById, r.paidById]).filter(Boolean) as string[])];
    const name = new Map((await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
    const cids = [...new Set(items.map((r) => r.contractId))];
    const [net, cover] = await Promise.all([netPaidMap(this.prisma, cids), requestCoverage(this.prisma, cids)]);
    return items.map((r) => {
      // Состояние договора — чтобы по заявке было видно, сколько всего, сколько уже оплачено и что останется после оплаты
      const d = contractDebt({ amount: r.contract.amount, openingPaid: r.contract.openingPaid, currency: r.contract.currency, newPaid: net.get(r.contractId) });
      return {
      id: r.id, contract: { id: r.contract.id, number: r.contract.number, status: r.contract.status, amount: r.contract.amount.toFixed(2), paid: d.totalPaid.toFixed(2), debt: d.debt.toFixed(2) }, supplier: r.contract.supplier,
      amount: r.amount.toFixed(2), currency: r.currency, dueDate: r.dueDate.toISOString().slice(0, 10), comment: r.comment, status: r.status,
      createdBy: { id: r.createdById, name: name.get(r.createdById) ?? null }, createdAt: r.createdAt,
      decidedBy: r.decidedById ? { id: r.decidedById, name: name.get(r.decidedById) ?? null } : null, decidedAt: r.decidedAt, rejectReason: r.rejectReason,
      // сколько по заявке уже оплачено (платежи приложения и рост «Оплачено» в таблице после её создания)
      paidAmount: cover.get(r.id)?.paid ?? '0.00', payState: cover.get(r.id)?.state ?? 'NONE',
      paidAt: r.paidAt, paidBy: r.paidById ? { id: r.paidById, name: name.get(r.paidById) ?? null } : null, paymentId: r.paymentId, paidNote: r.paidNote,
      };
    });
  }
  private async one(id: string, u: AuthUser) {
    const r = await this.prisma.paymentRequest.findFirst({ where: { id, contract: scoped(u) }, include });
    if (!r) throw new NotFoundException('Заявка не найдена');
    return r;
  }
  private async move(id: string, from: (typeof STATUSES)[number][], data: Prisma.PaymentRequestUpdateManyMutationInput) {
    const r = await this.prisma.paymentRequest.updateMany({ where: { id, status: { in: from } }, data });
    if (r.count !== 1) throw new ConflictException('Статус заявки уже изменён — обновите страницу');
  }

  @Get()
  @RequirePermission('payments.view')
  async list(@Query() raw: Record<string, string>, @CurrentUser() u: AuthUser) {
    const q = parse(z.object({ status: z.enum(STATUSES).optional(), from: dateStr.optional(), to: dateStr.optional(), contractId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(1000).default(300) }), raw);
    const items = await this.prisma.paymentRequest.findMany({
      where: { status: q.status, contractId: q.contractId, contract: scoped(u), ...(q.from || q.to ? { dueDate: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) } } : {}) },
      include, orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }], take: q.limit,
    });
    return { items: await this.view(items) };
  }

  /**
   * Платёжный календарь: по дням на N дней вперёд — согласованные и ожидающие согласования заявки, суммы по валютам
   * и эквивалент в UZS по подтверждённому курсу; отдельно — просроченные (дата прошла, а не оплачено).
   */
  @Get('calendar')
  @RequirePermission('payments.view')
  async calendar(@Query() raw: Record<string, string>, @CurrentUser() u: AuthUser) {
    const q = parse(z.object({ days: z.coerce.number().int().min(1).max(120).default(30) }), raw);
    const today = todayIso(), until = addDays(today, q.days - 1);
    const open = await this.prisma.paymentRequest.findMany({ where: { status: { in: ['REQUESTED', 'APPROVED'] }, dueDate: { lte: new Date(until) }, contract: scoped(u) }, include, orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }] });
    const book = await this.analytics.book();
    const set = book.asOf(today);
    const sum = (rs: Full[]) => {
      const by = new Map<CurrencyCode, Dec>();
      for (const r of rs) by.set(r.currency as CurrencyCode, (by.get(r.currency as CurrencyCode) ?? dec(0)).plus(r.amount.toString()));
      const byCurrency = CURRENCIES.filter((c) => by.has(c)).map((c) => ({ currency: c, amount: money(by.get(c)!).toFixed(2) }));
      let complete = true;
      const total = [...by].reduce((a, [c, v]) => { const u = book.toUzs(v, c, set).uzs; if (!u) complete = false; return u ? a.plus(u) : a; }, dec(0));
      return { byCurrency, totalUzs: by.size ? money(total).toFixed(2) : '0.00', uzsComplete: complete };
    };
    const views = new Map((await this.view(open)).map((v) => [v.id, v]));
    const overdue = open.filter((r) => r.dueDate.toISOString().slice(0, 10) < today);
    const days: { date: string; items: ReturnType<typeof views.get>[]; approved: ReturnType<typeof sum>; all: ReturnType<typeof sum> }[] = [];
    for (let i = 0; i < q.days; i++) {
      const date = addDays(today, i);
      const rs = open.filter((r) => r.dueDate.toISOString().slice(0, 10) === date);
      days.push({ date, items: rs.map((r) => views.get(r.id)), approved: sum(rs.filter((r) => r.status === 'APPROVED')), all: sum(rs) });
    }
    return {
      today, until, days,
      overdue: { items: overdue.map((r) => views.get(r.id)), ...sum(overdue) },
      totals: { approved: sum(open.filter((r) => r.status === 'APPROVED')), requested: sum(open.filter((r) => r.status === 'REQUESTED')) },
      awaiting: open.filter((r) => r.status === 'REQUESTED').length,
    };
  }

  @Post()
  @RequirePermission('payments.create')
  async create(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({ contractId: z.string().uuid(), amount: money2, dueDate: dateStr, comment: z.string().trim().max(1000).optional() }).strict(), body);
    if (d.dueDate < todayIso()) throw new BadRequestException('Дата оплаты по заявке не может быть в прошлом');
    const c = await this.prisma.contract.findFirst({ where: scoped(u, { id: d.contractId }) });
    if (!c) throw new BadRequestException('Договор не найден');
    if (c.status !== 'ACTIVE') throw new BadRequestException('Договор в архиве');
    const r = await this.prisma.paymentRequest.create({ data: { contractId: c.id, amount: d.amount, currency: c.currency, dueDate: new Date(d.dueDate), comment: d.comment || null, createdById: u.id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'request.create', entity: 'PaymentRequest', entityId: r.id, after: r, ip });
    return (await this.view([await this.one(r.id, u)]))[0];
  }

  @Patch(':id')
  @RequirePermission('payments.create')
  async update(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({ amount: money2.optional(), dueDate: dateStr.optional(), comment: z.string().trim().max(1000).optional() }).strict(), body);
    const before = await this.one(id, u);
    if (before.createdById !== u.id && u.role !== 'SUPER_ADMIN') throw new ForbiddenException('Изменять можно только свою заявку');
    if (before.status !== 'REQUESTED' && before.status !== 'REJECTED') throw new BadRequestException('Изменить можно заявку на согласовании или отклонённую');
    if (d.dueDate && d.dueDate < todayIso()) throw new BadRequestException('Дата оплаты по заявке не может быть в прошлом');
    await this.move(id, ['REQUESTED', 'REJECTED'], { ...(d.amount ? { amount: d.amount } : {}), ...(d.dueDate ? { dueDate: new Date(d.dueDate) } : {}), ...('comment' in d ? { comment: d.comment || null } : {}), status: 'REQUESTED', rejectReason: null, decidedById: null, decidedAt: null });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'request.update', entity: 'PaymentRequest', entityId: id, before, after: d, ip });
    return (await this.view([await this.one(id, u)]))[0];
  }

  @Post(':id/approve')
  @RequirePermission('payments.approve')
  async approve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    const r = await this.one(id, u);
    if (r.createdById === u.id && u.role !== 'SUPER_ADMIN') throw new ForbiddenException('Заявку не может согласовать тот, кто её создал');
    if (r.contract.status !== 'ACTIVE') throw new BadRequestException('Договор в архиве');
    await this.move(id, ['REQUESTED'], { status: 'APPROVED', decidedById: u.id, decidedAt: new Date() });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'request.approve', entity: 'PaymentRequest', entityId: id, after: { status: 'APPROVED' }, ip });
    void this.memoNotify.requestChanged(id, 'approved', { id: u.id, name: u.name }); // автору записки — в Telegram (в фоне)
    return (await this.view([await this.one(id, u)]))[0];
  }

  @Post(':id/reject')
  @RequirePermission('payments.approve')
  async reject(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { reason } = parse(z.object({ reason: z.string().trim().min(3, 'Укажите причину').max(500) }), body);
    await this.one(id, u);
    await this.move(id, ['REQUESTED', 'APPROVED'], { status: 'REJECTED', decidedById: u.id, decidedAt: new Date(), rejectReason: reason });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'request.reject', entity: 'PaymentRequest', entityId: id, after: { status: 'REJECTED' }, meta: { reason }, ip });
    void this.memoNotify.requestChanged(id, 'rejected', { id: u.id, name: u.name }, reason); // автору записки — в Telegram (в фоне)
    return (await this.view([await this.one(id, u)]))[0];
  }

  @Post(':id/cancel')
  @RequirePermission('payments.create')
  async cancel(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    const r = await this.one(id, u);
    if (r.createdById !== u.id && !u.permissions.includes('payments.approve')) throw new ForbiddenException('Отменить можно только свою заявку');
    await this.move(id, ['REQUESTED', 'APPROVED', 'REJECTED'], { status: 'CANCELLED' });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'request.cancel', entity: 'PaymentRequest', entityId: id, before: { status: r.status }, after: { status: 'CANCELLED' }, ip });
    return (await this.view([await this.one(id, u)]))[0];
  }

  /** Оплачено: связать с платежом этого договора или отметить с пояснением (например, «оплачено, видно в таблице»). */
  @Post(':id/paid')
  @RequirePermission('payments.create')
  async paid(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({ paymentId: z.string().uuid().optional(), note: z.string().trim().max(500).optional() }).strict().refine((x) => x.paymentId || (x.note && x.note.length >= 3), 'Выберите платёж или напишите, чем оплачено'), body);
    const r = await this.one(id, u);
    if (r.status !== 'APPROVED') throw new BadRequestException('Отметить оплату можно только у согласованной заявки');
    if (d.paymentId) {
      const p = await this.prisma.payment.findUnique({ where: { id: d.paymentId } });
      if (!p || p.contractId !== r.contractId) throw new BadRequestException('Платёж не найден по этому договору');
      if (!['PENDING', 'APPROVED'].includes(p.status) || p.kind !== 'PAYMENT') throw new BadRequestException('Платёж должен быть оплатой, подтверждённой или ожидающей подтверждения');
      if (await this.prisma.paymentRequest.findFirst({ where: { paymentId: p.id, id: { not: id } } })) throw new ConflictException('Этот платёж уже закрывает другую заявку');
    }
    if (d.paymentId) {
      await this.move(id, ['APPROVED'], { status: 'PAID', paidAt: new Date(), paidById: u.id, paymentId: d.paymentId, paidNote: d.note || null });
      await this.audit.log({ userId: u.id, userEmail: u.email, action: 'request.paid', entity: 'PaymentRequest', entityId: id, after: { status: 'PAID', paymentId: d.paymentId, note: d.note ?? null }, ip });
    } else {
      await this.payFromRequest(u, r, d.note!, ip);
    }
    void this.memoNotify.requestChanged(id, 'paid', { id: u.id, name: u.name }); // автору записки — в Telegram (в фоне)
    return (await this.view([await this.one(id, u)]))[0];
  }

  /**
   * «Оплачено» без выбранного платежа: создаём платёж на сумму заявки сегодняшней датой и сразу подтверждаем, если можно —
   * у пользователя есть право подтверждать, и подтверждает не тот же человек, что согласовал заявку (суперадмину можно),
   * период открыт, документ не обязателен, нет переплаты. Иначе платёж ждёт подтверждения в «Платежах».
   */
  private async payFromRequest(u: AuthUser, r: Full, note: string, ip: string | null) {
    const day = todayIso();
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Contract" WHERE id = ${r.contractId} FOR UPDATE`;
      const c = await tx.contract.findUniqueOrThrow({ where: { id: r.contractId } });
      if (c.status !== 'ACTIVE') throw new BadRequestException('Договор в архиве');
      if (r.currency !== c.currency) throw new BadRequestException('Валюта заявки не совпадает с валютой договора');
      const flip = await tx.paymentRequest.updateMany({ where: { id: r.id, status: 'APPROVED' }, data: { status: 'PAID', paidAt: new Date(), paidById: u.id, paidNote: note } });
      if (flip.count !== 1) throw new ConflictException('Статус заявки уже изменён — обновите страницу');
      const p = await tx.payment.create({
        data: { contractId: c.id, paymentDate: new Date(day), amount: r.amount, currency: r.currency, kind: 'PAYMENT', status: 'PENDING', submittedAt: new Date(), createdById: u.id,
          idempotencyKey: `request:${r.id}`, comment: `Оплата по заявке на оплату: ${note}`.slice(0, 1000) },
      });
      await tx.paymentRequest.update({ where: { id: r.id }, data: { paymentId: p.id } });
      await this.audit.log({ userId: u.id, userEmail: u.email, action: 'payment.create', entity: 'Payment', entityId: p.id, after: p, meta: { fromRequest: r.id }, ip }, tx);
      // Можно ли подтвердить сразу
      let why: string | null = null;
      if (!u.permissions.includes('payments.approve')) why = 'нет права подтверждать платежи';
      else if (u.role !== 'SUPER_ADMIN' && r.decidedById === u.id) why = 'заявку согласовал тот же пользователь';
      else if (await this.period.assertOpen([day], 'Платёж', tx).then(() => false, () => true)) why = 'период закрыт';
      else {
        const policy = (await tx.appSetting.findUnique({ where: { key: 'paymentPolicy' } }))?.value as { requireDocument?: boolean } | null | undefined;
        if (policy?.requireDocument) why = 'по правилам нужен документ';
      }
      if (!why) {
        const agg = await tx.payment.aggregate({ _sum: { signedAmount: true }, where: { contractId: c.id, status: 'APPROVED', reflectedInOpening: false } });
        const over = dec(c.openingPaid.toString()).plus(agg._sum.signedAmount?.toString() ?? 0).plus(r.amount.toString()).minus(c.amount.toString());
        if (over.gt(0)) why = `переплата ${money(over).toFixed(2)} ${c.currency}`;
      }
      if (!why) {
        await tx.payment.update({ where: { id: p.id }, data: { status: 'APPROVED', approvedById: u.id, approvedAt: new Date(), signedAmount: r.amount } });
        await this.audit.log({ userId: u.id, userEmail: u.email, action: 'payment.approve', entity: 'Payment', entityId: p.id, before: { status: 'PENDING' }, after: { status: 'APPROVED', signedAmount: r.amount.toFixed(2) }, meta: { selfApproved: true, fromRequest: r.id, contractId: c.id }, ip }, tx);
      }
      await this.audit.log({ userId: u.id, userEmail: u.email, action: 'request.paid', entity: 'PaymentRequest', entityId: r.id, after: { status: 'PAID', paymentId: p.id, note, paymentStatus: why ? 'PENDING' : 'APPROVED', pendingReason: why }, ip }, tx);
    });
  }
}
