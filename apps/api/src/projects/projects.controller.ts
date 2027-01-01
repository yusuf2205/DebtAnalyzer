import { Controller, Get, NotFoundException, Query } from '@nestjs/common';
import { fuzzyFilter, type Dec } from '@pf/shared';
import { z } from 'zod';
import { AnalyticsService, type Fact } from '../analytics/analytics.service';
import { CurrentUser, RequirePermission } from '../auth/decorators';
import { contractScope } from '../common/contract-scope';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';

/** Ключ проекта: «№ Заказа/Проект» договора без регистра и лишних пробелов («10260534», «Завод учун»). */
export const projectKey = (p: string | null | undefined) => (p ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

type Money = { currency: string; amount: string; paid: string; debt: string; contracts: number };
const totals = (facts: Fact[]): Money[] => {
  const m = new Map<string, { amount: Dec; paid: Dec; debt: Dec; contracts: number }>();
  for (const f of facts) {
    const t = m.get(f.currency);
    if (t) { t.amount = t.amount.plus(f.amount); t.paid = t.paid.plus(f.paid); t.debt = t.debt.plus(f.debt); t.contracts++; }
    else m.set(f.currency, { amount: f.amount, paid: f.paid, debt: f.debt, contracts: 1 });
  }
  return [...m].sort((a, b) => b[1].contracts - a[1].contracts).map(([currency, t]) => ({ currency, amount: t.amount.toFixed(2), paid: t.paid.toFixed(2), debt: t.debt.toFixed(2), contracts: t.contracts }));
};

/**
 * Проекты и заказы («№ Заказа/Проект» у договоров): с кем работали, сколько закуплено и сколько ушло денег.
 * Видимость — как у договоров (менеджер видит свои договоры).
 */
@Controller('projects')
export class ProjectsController {
  constructor(private prisma: PrismaService, private analytics: AnalyticsService) {}

  private async facts(u: AuthUser) {
    return (await this.analytics.portfolio({ status: 'ALL', scope: contractScope(u) })).filter((f) => projectKey(f.project));
  }

  @Get()
  @RequirePermission('contracts.view')
  async list(@CurrentUser() u: AuthUser, @Query() raw: Record<string, string>) {
    const q = parse(z.object({ q: z.string().trim().max(100).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), raw);
    const groups = new Map<string, Fact[]>();
    for (const f of await this.facts(u)) { const k = projectKey(f.project); groups.set(k, [...(groups.get(k) ?? []), f]); }
    let items = [...groups.values()].map((fs) => ({
      name: fs.map((f) => f.project!.replace(/\s+/g, ' ').trim()).sort((a, b) => fs.filter((f) => f.project?.trim() === b).length - fs.filter((f) => f.project?.trim() === a).length)[0]!,
      contracts: fs.length, suppliers: new Set(fs.map((f) => f.supplier.id)).size, totals: totals(fs),
    }));
    items = q.q ? fuzzyFilter(items, q.q, (p) => [p.name], { sort: true }) : items.sort((a, b) => b.contracts - a.contracts || a.name.localeCompare(b.name, 'ru'));
    return { total: items.length, items: items.slice(0, q.limit) };
  }

  @Get('detail')
  @RequirePermission('contracts.view')
  async detail(@CurrentUser() u: AuthUser, @Query() raw: Record<string, string>) {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(300) }), raw);
    const key = projectKey(name);
    const fs = (await this.facts(u)).filter((f) => projectKey(f.project) === key);
    if (!fs.length) throw new NotFoundException('Проект или заказ не найден');
    const ids = fs.map((f) => f.id);
    const [extra, pays, memos] = await Promise.all([
      this.prisma.contract.findMany({ where: { id: { in: ids } }, select: { id: true, contractDate: true, goods: true, deliveredAt: true, supplier: { select: { taxId: true } } } }),
      this.prisma.payment.findMany({ where: { contractId: { in: ids }, status: 'APPROVED', kind: 'PAYMENT' }, select: { paymentDate: true }, orderBy: { paymentDate: 'asc' } }),
      this.prisma.paymentMemo.findMany({ where: { OR: [{ contractId: { in: ids } }, { lines: { some: { contractId: { in: ids } } } }] }, select: { id: true, number: true, memoDate: true, amount: true, currency: true, status: true, contract: { select: { number: true, supplier: { select: { name: true } } } } }, orderBy: { memoDate: 'desc' }, take: 50 }),
    ]);
    const ex = new Map(extra.map((c) => [c.id, c]));
    const bySup = new Map<string, Fact[]>();
    for (const f of fs) bySup.set(f.supplier.id, [...(bySup.get(f.supplier.id) ?? []), f]);
    const dates = extra.map((c) => c.contractDate?.toISOString().slice(0, 10)).filter(Boolean).sort() as string[];
    return {
      name: fs[0]!.project!.replace(/\s+/g, ' ').trim(),
      totals: totals(fs),
      contractsCount: fs.length,
      delivered: extra.filter((c) => c.deliveredAt).length,
      period: { from: dates[0] ?? null, to: dates.at(-1) ?? null, firstPayment: pays[0]?.paymentDate.toISOString().slice(0, 10) ?? null, lastPayment: pays.at(-1)?.paymentDate.toISOString().slice(0, 10) ?? null, payments: pays.length },
      executors: [...new Set(fs.map((f) => f.executor?.trim()).filter(Boolean))] as string[],
      suppliers: [...bySup.values()].map((l) => ({ id: l[0]!.supplier.id, name: l[0]!.supplier.name, taxId: ex.get(l[0]!.id)?.supplier.taxId ?? null, contracts: l.length, totals: totals(l) }))
        .sort((a, b) => b.contracts - a.contracts || a.name.localeCompare(b.name, 'ru')),
      contracts: fs.map((f) => {
        const e = ex.get(f.id);
        return { id: f.id, number: f.number, date: e?.contractDate?.toISOString().slice(0, 10) ?? null, supplier: f.supplier, goods: e?.goods ?? null, currency: f.currency,
          amount: f.amount.toFixed(2), paid: f.paid.toFixed(2), debt: f.debt.toFixed(2), executor: f.executor, status: f.status, deliveredAt: e?.deliveredAt ?? null };
      }).sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')),
      memos: memos.map((m) => ({ id: m.id, number: m.number, date: m.memoDate.toISOString().slice(0, 10), amount: m.amount.toFixed(2), currency: m.currency, status: m.status, contract: m.contract.number, supplier: m.contract.supplier.name })),
    };
  }
}
