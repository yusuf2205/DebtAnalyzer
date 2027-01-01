import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { dec, money } from '@pf/shared';
import { AuditService } from '../audit/audit.service';
import { scoped } from '../common/contract-scope';
import { contractDebt, netPaidMap } from '../common/metrics';
import { PeriodService } from '../period/period.service';
import { PrismaService } from '../prisma/prisma.service';
import { createPayment, type PayUser } from './pay-core';

export type PayTarget = { kind: 'request'; requestId: string; contractId: string; contractNo: string | null; supplier: string; amount: string; currency: string }
  | { kind: 'contract'; contractId: string; contractNo: string | null; supplier: string; debt: string; currency: string };

/**
 * Сопоставление оплаты (платёжка из бота, строка банковской выписки) с учётом: сначала согласованная заявка на ту же сумму
 * у этого поставщика, иначе договор поставщика, по которому долг не меньше суммы. И проведение: платёж + закрытие заявки.
 */
@Injectable()
export class PayMatchService {
  constructor(private prisma: PrismaService, private audit: AuditService, private period: PeriodService) {}

  async supplierByInn(inn: string | null) {
    if (!inn) return null;
    return this.prisma.supplier.findFirst({ where: { taxId: inn, status: 'ACTIVE' }, select: { id: true, name: true, taxId: true } });
  }

  /** Куда отнести оплату поставщику на эту сумму. user — видимость договоров (для бота); без него — все договоры. */
  async targets(supplierId: string, amount: string, currency: string, user?: PayUser | null): Promise<PayTarget[]> {
    const where: Prisma.ContractWhereInput = { supplierId, status: 'ACTIVE', currency: currency as never, ...(user ? scoped(user as never) : {}) };
    const reqs = await this.prisma.paymentRequest.findMany({ where: { status: 'APPROVED', amount: money(amount).toFixed(2), currency: currency as never, contract: where }, include: { contract: { select: { id: true, number: true, supplier: { select: { name: true } } } } }, orderBy: { dueDate: 'asc' } });
    if (reqs.length) return reqs.map((r) => ({ kind: 'request', requestId: r.id, contractId: r.contractId, contractNo: r.contract.number, supplier: r.contract.supplier.name, amount: r.amount.toFixed(2), currency: r.currency }));
    const cs = await this.prisma.contract.findMany({ where, include: { supplier: { select: { name: true } } }, orderBy: { contractDate: 'asc' } });
    const net = await netPaidMap(this.prisma, cs.map((c) => c.id));
    return cs
      .map((c) => ({ c, debt: contractDebt({ ...c, newPaid: net.get(c.id) }).debt }))
      .filter((x) => x.debt.gte(dec(amount)))
      .map((x) => ({ kind: 'contract' as const, contractId: x.c.id, contractNo: x.c.number, supplier: x.c.supplier.name, debt: money(x.debt).toFixed(2), currency: x.c.currency }));
  }

  /**
   * Провести оплату: платёж по договору (подтверждается сразу, если можно — см. createPayment) и, если это заявка, закрыть её.
   * key — ключ идемпотентности: та же платёжка или строка выписки второй раз не проводится.
   */
  async post(u: PayUser, t: PayTarget, o: { amount: string; date: string; docNo?: string | null; comment: string; key: string; via: string; file?: { filename: string; mime: string; size: number; sha256: string; path: string } | null }, ip: string | null = null) {
    if (await this.prisma.payment.findUnique({ where: { idempotencyKey: o.key }, select: { id: true } })) throw new ConflictException('Эта оплата уже проведена');
    return this.prisma.$transaction(async (tx) => {
      // «Четыре глаза»: оплата по согласованной другим заявке подтверждается сразу; без заявки или по своей же — ждёт второго
      let hold: string | null = null;
      if (t.kind === 'request') {
        const r = await tx.paymentRequest.findUnique({ where: { id: t.requestId } });
        if (!r || r.status !== 'APPROVED') throw new ConflictException('Заявку уже оплатили или изменили — обновите данные');
        if (!dec(r.amount.toString()).eq(dec(o.amount))) throw new BadRequestException('Сумма оплаты не совпадает с заявкой');
        if (u.role !== 'SUPER_ADMIN' && r.decidedById === u.id) hold = 'заявку согласовал тот же пользователь';
      } else if (u.role !== 'SUPER_ADMIN') hold = 'оплата без согласованной заявки';
      const res = await createPayment(tx, { audit: this.audit, period: this.period }, u, {
        contractId: t.contractId, amount: o.amount, currency: t.currency, paymentDate: o.date, comment: o.comment, bankDocument: o.docNo ? `п/п № ${o.docNo}` : null,
        idempotencyKey: o.key, holdReason: hold, meta: { via: o.via, ...(t.kind === 'request' ? { fromRequest: t.requestId } : {}) }, ip,
      });
      if (o.file) await tx.paymentDocument.create({ data: { paymentId: res.payment.id, ...o.file, uploadedById: u.id } });
      if (t.kind === 'request') {
        await tx.paymentRequest.update({ where: { id: t.requestId }, data: { status: 'PAID', paidAt: new Date(), paidById: u.id, paymentId: res.payment.id, paidNote: o.comment.slice(0, 500) } });
        await this.audit.log({ userId: u.id, userEmail: u.email, action: 'request.paid', entity: 'PaymentRequest', entityId: t.requestId, after: { status: 'PAID', paymentId: res.payment.id, paymentStatus: res.approved ? 'APPROVED' : 'PENDING', pendingReason: res.why }, meta: { via: o.via }, ip }, tx);
      }
      return res;
    });
  }
}
