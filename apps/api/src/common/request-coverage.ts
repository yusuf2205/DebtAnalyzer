import { dec, money, type Dec } from '@pf/shared';
import type { PrismaService } from '../prisma/prisma.service';

export type PayState = 'NONE' | 'PARTIAL' | 'PAID';
export interface Coverage { paid: string; state: PayState }

/**
 * Сколько оплачено по каждой заявке. Оплата — это подтверждённые платежи приложения и рост «Оплачено» в Google Таблице
 * (бухгалтер отмечает оплату там). Каждая оплата гасит самую раннюю ещё не закрытую заявку по этому договору,
 * созданную до оплаты (по очереди, без двойного учёта). Заявка, отмеченная «Оплачено» вручную, считается оплаченной целиком
 * и тоже забирает свою оплату, чтобы та не досталась следующей заявке. Отклонённые и отменённые заявки не участвуют.
 */
export async function requestCoverage(prisma: Pick<PrismaService, 'paymentRequest' | 'payment' | 'sheetChange'>, contractIds: string[]): Promise<Map<string, Coverage>> {
  const out = new Map<string, Coverage>();
  const ids = [...new Set(contractIds)];
  if (!ids.length) return out;
  const [reqs, pays, sheet] = await Promise.all([
    prisma.paymentRequest.findMany({ where: { contractId: { in: ids }, status: { in: ['REQUESTED', 'APPROVED', 'PAID'] } }, select: { id: true, contractId: true, amount: true, status: true, createdAt: true }, orderBy: { createdAt: 'asc' } }),
    prisma.payment.findMany({ where: { contractId: { in: ids }, status: 'APPROVED', kind: 'PAYMENT' }, select: { contractId: true, amount: true, approvedAt: true, createdAt: true } }),
    prisma.sheetChange.findMany({ where: { contractId: { in: ids }, kind: 'PAID', revertedAt: null }, select: { contractId: true, fromValue: true, toValue: true, at: true } }),
  ]);
  const events = new Map<string, { at: Date; amount: Dec }[]>();
  const add = (cid: string | null, at: Date, amount: Dec) => { if (!cid || !amount.gt(0)) return; const l = events.get(cid) ?? []; l.push({ at, amount }); events.set(cid, l); };
  for (const p of pays) add(p.contractId, p.approvedAt ?? p.createdAt, dec(p.amount.toString()));
  for (const s of sheet) { try { add(s.contractId, s.at, dec(s.toValue ?? '0').minus(s.fromValue ?? '0')); } catch { /* в ячейке не число */ } }

  const byContract = new Map<string, typeof reqs>();
  for (const r of reqs) byContract.set(r.contractId, [...(byContract.get(r.contractId) ?? []), r]);
  for (const [cid, list] of byContract) {
    const got = new Map(list.map((r) => [r.id, dec(0)]));
    for (const e of (events.get(cid) ?? []).sort((a, b) => a.at.getTime() - b.at.getTime())) {
      let left = e.amount;
      for (const r of list) {
        if (left.lte(0)) break;
        if (r.createdAt > e.at) break;
        const need = dec(r.amount.toString()).minus(got.get(r.id)!);
        if (need.lte(0)) continue;
        const take = left.lt(need) ? left : need;
        got.set(r.id, got.get(r.id)!.plus(take)); left = left.minus(take);
      }
    }
    for (const r of list) {
      const amount = dec(r.amount.toString());
      const paid = r.status === 'PAID' ? amount : got.get(r.id)!;
      out.set(r.id, { paid: money(paid).toFixed(2), state: paid.gte(amount) ? 'PAID' : paid.gt(0) ? 'PARTIAL' : 'NONE' });
    }
  }
  return out;
}
