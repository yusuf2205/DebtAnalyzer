import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { fuzzyFilter } from '@pf/shared';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, RequirePermission } from '../auth/decorators';
import { assertContractVisible, contractScope, type ScopeUser } from '../common/contract-scope';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { itemKey } from '../memos/items-extract';
import { PrismaService } from '../prisma/prisma.service';

type Row = { id: string; name: string; nameKey: string; unit: string | null; qty: string | null; price: number; amount: string | null; currency: string; date: string;
  contract: { id: string; number: string | null }; supplier: { id: string; name: string } };
const pct = (now: number, was: number) => (was > 0 ? Math.round(((now - was) / was) * 1000) / 10 : null);

/** Все видимые пользователю покупки (строки товаров договоров), по дате договора. */
export async function purchases(prisma: PrismaService, u: ScopeUser, where: { nameKey?: string } = {}): Promise<Row[]> {
  const rows = await prisma.contractItem.findMany({
    where: { ...where, contract: { AND: [{ status: { in: ['ACTIVE', 'ARCHIVED'] } }, contractScope(u)] } },
    select: { id: true, name: true, nameKey: true, unit: true, qty: true, price: true, amount: true, currency: true, contract: { select: { id: true, number: true, contractDate: true, createdAt: true, supplier: { select: { id: true, name: true } } } } },
    take: 20000,
  });
  return rows.map((r) => ({ id: r.id, name: r.name, nameKey: r.nameKey, unit: r.unit, qty: r.qty?.toString() ?? null, price: Number(r.price), amount: r.amount?.toFixed(2) ?? null, currency: r.currency,
    date: (r.contract.contractDate ?? r.contract.createdAt).toISOString().slice(0, 10), contract: { id: r.contract.id, number: r.contract.number }, supplier: r.contract.supplier }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Сводка по товару: последняя цена, минимум, максимум, изменение к прошлой покупке (в основной валюте товара). */
export function summarize(list: Row[]) {
  const cur = [...list.reduce((m, r) => m.set(r.currency, (m.get(r.currency) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1])[0]![0];
  const same = list.filter((r) => r.currency === cur);
  const last = same.at(-1)!, prev = same.at(-2) ?? null;
  const min = same.reduce((a, r) => (r.price < a.price ? r : a)), max = same.reduce((a, r) => (r.price > a.price ? r : a));
  const p = (r: Row) => ({ price: r.price.toFixed(2), date: r.date, supplier: r.supplier.name, contractId: r.contract.id });
  return {
    key: last.nameKey, name: last.name, unit: last.unit, currency: cur, purchases: list.length, suppliers: new Set(list.map((r) => r.supplier.id)).size,
    last: p(last), prev: prev ? p(prev) : null, min: p(min), max: p(max), change: prev ? pct(last.price, prev.price) : null,
  };
}

/**
 * История цен по товару: по каким ценам и у кого покупали. Данные — строки таблицы товаров в договорах
 * (из файла договора или добавленные вручную). Видимость — как у договоров.
 */
@Controller()
export class PricesController {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  @Get('prices')
  @RequirePermission('contracts.view')
  async list(@CurrentUser() u: AuthUser, @Query() raw: Record<string, string>) {
    const q = parse(z.object({ q: z.string().trim().max(100).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), raw);
    const groups = new Map<string, Row[]>();
    for (const r of await purchases(this.prisma, u)) groups.set(r.nameKey, [...(groups.get(r.nameKey) ?? []), r]);
    let items = [...groups.values()].map(summarize);
    items = q.q ? fuzzyFilter(items, q.q, (i) => [i.name], { sort: true }) : items.sort((a, b) => b.purchases - a.purchases || b.last.date.localeCompare(a.last.date));
    return { total: items.length, items: items.slice(0, q.limit) };
  }

  @Get('prices/item')
  @RequirePermission('contracts.view')
  async item(@CurrentUser() u: AuthUser, @Query() raw: Record<string, string>) {
    const { key } = parse(z.object({ key: z.string().trim().min(1).max(300) }), raw);
    const list = await purchases(this.prisma, u, { nameKey: itemKey(key) });
    if (!list.length) throw new NotFoundException('Товар не найден');
    const s = summarize(list);
    const bySup = new Map<string, Row[]>();
    for (const r of list) bySup.set(r.supplier.id, [...(bySup.get(r.supplier.id) ?? []), r]);
    let prevPrice: Record<string, number> = {};
    return {
      ...s,
      rows: list.map((r) => { const was = prevPrice[r.currency]; prevPrice = { ...prevPrice, [r.currency]: r.price }; return { ...r, price: r.price.toFixed(2), change: was !== undefined ? pct(r.price, was) : null }; }).reverse(),
      suppliers: [...bySup.values()].map((l) => { const same = l.filter((r) => r.currency === s.currency); const last = (same.length ? same : l).at(-1)!;
        return { id: last.supplier.id, name: last.supplier.name, purchases: l.length, lastPrice: last.price.toFixed(2), lastDate: last.date, currency: last.currency,
          minPrice: Math.min(...(same.length ? same : l).map((r) => r.price)).toFixed(2) }; })
        .sort((a, b) => Number(a.lastPrice) - Number(b.lastPrice)),
    };
  }

  /** Товары договора и сравнение с прошлой покупкой того же товара (у любого поставщика, раньше по дате). */
  @Get('contracts/:id/items')
  @RequirePermission('contracts.view')
  async contractItems(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await assertContractVisible(this.prisma, u, id);
    const items = await this.prisma.contractItem.findMany({ where: { contractId: id }, orderBy: { position: 'asc' } });
    const c = await this.prisma.contract.findUniqueOrThrow({ where: { id }, select: { contractDate: true, createdAt: true } });
    const date = (c.contractDate ?? c.createdAt).toISOString().slice(0, 10);
    const keys = [...new Set(items.map((i) => i.nameKey))];
    const all = keys.length ? (await purchases(this.prisma, u)).filter((r) => keys.includes(r.nameKey) && r.contract.id !== id) : [];
    return {
      items: items.map((i) => {
        const others = all.filter((r) => r.nameKey === i.nameKey && r.currency === i.currency);
        const before = others.filter((r) => r.date <= date).at(-1) ?? null;
        const best = others.length ? others.reduce((a, r) => (r.price < a.price ? r : a)) : null;
        const price = Number(i.price);
        return { id: i.id, position: i.position, name: i.name, key: i.nameKey, unit: i.unit, qty: i.qty?.toString() ?? null, price: i.price.toFixed(2), amount: i.amount?.toFixed(2) ?? null, currency: i.currency, source: i.source,
          prev: before ? { price: before.price.toFixed(2), date: before.date, supplier: before.supplier.name, contractId: before.contract.id, change: pct(price, before.price) } : null,
          best: best && best.price < price ? { price: best.price.toFixed(2), date: best.date, supplier: best.supplier.name, contractId: best.contract.id } : null,
          purchases: others.length + 1 };
      }),
    };
  }

  @Post('contracts/:id/items')
  @RequirePermission('contracts.manage')
  async addItem(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const money = z.string().trim().transform((v) => v.replace(/[\s\u00a0]/g, '').replace(',', '.')).pipe(z.string().regex(/^\d{1,18}(\.\d{1,4})?$/, 'Число, например 450000 или 12,5'));
    const d = parse(z.object({ name: z.string().trim().min(2).max(300), unit: z.string().trim().max(30).optional(), qty: money.optional(), price: money, amount: money.optional() }).strict(), body);
    await assertContractVisible(this.prisma, u, id);
    const c = await this.prisma.contract.findUniqueOrThrow({ where: { id }, select: { currency: true } });
    const pos = ((await this.prisma.contractItem.aggregate({ where: { contractId: id }, _max: { position: true } }))._max.position ?? 0) + 1;
    const amount = d.amount ?? (d.qty ? (Number(d.qty) * Number(d.price)).toFixed(2) : null);
    const it = await this.prisma.contractItem.create({ data: { contractId: id, position: pos, name: d.name, nameKey: itemKey(d.name), unit: d.unit || null, qty: d.qty || null, price: Number(d.price).toFixed(2), amount, currency: c.currency, source: 'manual' } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.item_add', entity: 'Contract', entityId: id, after: { itemId: it.id, name: it.name, price: it.price.toFixed(2), qty: d.qty ?? null }, ip });
    return { id: it.id };
  }

  @Delete('contracts/:id/items/:itemId')
  @RequirePermission('contracts.manage')
  @HttpCode(204)
  async deleteItem(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('itemId', ParseUUIDPipe) itemId: string, @ClientIp() ip: string | null) {
    await assertContractVisible(this.prisma, u, id);
    const it = await this.prisma.contractItem.findFirst({ where: { id: itemId, contractId: id } });
    if (!it) throw new NotFoundException('Товар не найден');
    await this.prisma.contractItem.delete({ where: { id: itemId } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.item_delete', entity: 'Contract', entityId: id, before: { itemId, name: it.name, price: it.price.toFixed(2) }, ip });
  }
}
