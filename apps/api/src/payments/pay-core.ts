import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { dec, money } from '@pf/shared';
import type { AuditService } from '../audit/audit.service';
import type { PeriodService } from '../period/period.service';

type Tx = Prisma.TransactionClient;
/** Кто проводит оплату (пользователь сайта или бота). */
export type PayUser = { id: string; email: string; role: string; permissions: readonly string[] };

export interface PayInput {
  contractId: string;
  amount: string;
  currency: string;
  /** YYYY-MM-DD */
  paymentDate: string;
  comment: string;
  bankDocument?: string | null;
  transactionNo?: string | null;
  idempotencyKey: string;
  /** Причина не подтверждать сразу, известная вызывающему (например, «заявку согласовал тот же пользователь») */
  holdReason?: string | null;
  meta?: Record<string, unknown>;
  ip?: string | null;
}

/**
 * Создаёт оплату по договору (ожидает подтверждения) и сразу подтверждает её, если это можно: у пользователя есть право
 * подтверждать платежи, период открыт, документ не обязателен по правилам, нет переплаты и нет причины от вызывающего.
 * Иначе платёж остаётся в «Платежах» на подтверждение. Вызывать внутри транзакции: договор блокируется.
 */
export async function createPayment(tx: Tx, deps: { audit: AuditService; period: PeriodService }, u: PayUser, o: PayInput) {
  await tx.$queryRaw`SELECT id FROM "Contract" WHERE id = ${o.contractId} FOR UPDATE`;
  const c = await tx.contract.findUniqueOrThrow({ where: { id: o.contractId } });
  if (c.status !== 'ACTIVE') throw new BadRequestException('Договор в архиве');
  if (o.currency !== c.currency) throw new BadRequestException('Валюта платежа не совпадает с валютой договора');
  const amount = money(o.amount);
  if (amount.lte(0)) throw new BadRequestException('Сумма платежа должна быть больше нуля');
  const p = await tx.payment.create({
    data: {
      contractId: c.id, paymentDate: new Date(o.paymentDate), amount: amount.toFixed(2), currency: c.currency, kind: 'PAYMENT', status: 'PENDING', submittedAt: new Date(), createdById: u.id,
      idempotencyKey: o.idempotencyKey, comment: o.comment.slice(0, 1000), bankDocument: o.bankDocument?.slice(0, 200) || null, transactionNo: o.transactionNo?.slice(0, 100) || null,
    },
  });
  await deps.audit.log({ userId: u.id, userEmail: u.email, action: 'payment.create', entity: 'Payment', entityId: p.id, after: p, meta: o.meta, ip: o.ip ?? null }, tx);
  let why: string | null = o.holdReason ?? null;
  if (!why && !u.permissions.includes('payments.approve')) why = 'нет права подтверждать платежи';
  if (!why && (await deps.period.assertOpen([o.paymentDate], 'Платёж', tx).then(() => false, () => true))) why = 'период закрыт';
  if (!why) {
    const policy = (await tx.appSetting.findUnique({ where: { key: 'paymentPolicy' } }))?.value as { requireDocument?: boolean } | null | undefined;
    if (policy?.requireDocument) why = 'по правилам нужен документ';
  }
  if (!why) {
    const agg = await tx.payment.aggregate({ _sum: { signedAmount: true }, where: { contractId: c.id, status: 'APPROVED', reflectedInOpening: false } });
    const over = dec(c.openingPaid.toString()).plus(agg._sum.signedAmount?.toString() ?? 0).plus(amount).minus(c.amount.toString());
    if (over.gt(0)) why = `переплата ${money(over).toFixed(2)} ${c.currency}`;
  }
  if (!why) {
    await tx.payment.update({ where: { id: p.id }, data: { status: 'APPROVED', approvedById: u.id, approvedAt: new Date(), signedAmount: amount.toFixed(2) } });
    await deps.audit.log({ userId: u.id, userEmail: u.email, action: 'payment.approve', entity: 'Payment', entityId: p.id, before: { status: 'PENDING' }, after: { status: 'APPROVED', signedAmount: amount.toFixed(2) }, meta: { selfApproved: true, contractId: c.id, ...(o.meta ?? {}) }, ip: o.ip ?? null }, tx);
  }
  return { payment: p, approved: !why, why };
}
