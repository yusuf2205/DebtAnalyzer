import type { Prisma } from '@prisma/client';
import { fuzzyFilter } from '@pf/shared';
import type { PrismaService } from '../prisma/prisma.service';

/** Текст договора для «умного» поиска: номер, товар, проект, поставщик, его другие написания и ИНН. */
export const contractSearchText = (c: { number: string | null; goods?: string | null; project?: string | null; supplier: { name: string; taxId?: string | null; aliases?: { alias: string }[] } }) =>
  [c.number, c.goods, c.project, c.supplier.name, c.supplier.taxId, ...(c.supplier.aliases ?? []).map((a) => a.alias)];

/**
 * Договоры, подходящие к запросу (кириллица/латиница, по звучанию, другая раскладка — см. @pf/shared fuzzy).
 * Для выборок, которые фильтруются в БД: условие «id из этого списка».
 */
export async function fuzzyContractIds(prisma: PrismaService, q: string, where: Prisma.ContractWhereInput = {}): Promise<string[]> {
  const all = await prisma.contract.findMany({ where, select: { id: true, number: true, goods: true, project: true, supplier: { select: { name: true, taxId: true, aliases: { select: { alias: true } } } } } });
  return fuzzyFilter(all, q, contractSearchText).map((c) => c.id);
}
