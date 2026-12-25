import { NotFoundException } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@prisma/client';

/** Пользователь в объёме, нужном для проверки видимости договоров. */
export interface ScopeUser { id: string; permissions: readonly string[] }

/** Видит все договоры (суперадмин, админ, финансы, просмотр; в настраиваемой роли — право «Видит все договоры»). */
export const seesAllContracts = (u: ScopeUser) => u.permissions.includes('contracts.all');

/**
 * Какие договоры видит пользователь. Без права «Видит все договоры» (менеджер) — только заведённые им самим
 * (на сайте или через Telegram). Договоры без автора-менеджера (импорт, Google Таблица) видят только те, у кого право есть.
 * Google Таблица не ограничивается — там все договоры.
 */
export function contractScope(u: ScopeUser): Prisma.ContractWhereInput {
  return seesAllContracts(u) ? {} : { createdById: u.id };
}

/** Условие договора, дополненное ограничением видимости. */
export function scoped(u: ScopeUser, where: Prisma.ContractWhereInput = {}): Prisma.ContractWhereInput {
  return seesAllContracts(u) ? where : { AND: [where, contractScope(u)] };
}

/** Договор виден пользователю? Иначе — «не найден» (не раскрываем, что такой договор есть). */
export async function assertContractVisible(prisma: Pick<PrismaClient, 'contract'>, u: ScopeUser, contractId: string | null | undefined, message = 'Договор не найден') {
  if (!contractId) return;
  if (seesAllContracts(u)) return;
  const ok = await prisma.contract.count({ where: { id: contractId, ...contractScope(u) } });
  if (!ok) throw new NotFoundException(message);
}
