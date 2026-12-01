import { ConflictException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export const PERIOD_KEY = 'periodLock';
export interface PeriodLock {
  /** Последний закрытый день (включительно), «YYYY-MM-DD»; null — ничего не закрыто. */
  closedThrough: string | null;
  history: { at: string; byEmail: string; action: 'close' | 'reopen'; from: string | null; to: string | null; reason?: string | null }[];
}

const ru = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * Закрытие периода: после сверки месяц «замораживается». Платежи с датой в закрытом периоде нельзя создать, изменить,
 * подтвердить, отклонить или отменить; исправление — только сторно/исправлением с датой в открытом периоде.
 * Отчёты за закрытые месяцы перестают меняться задним числом.
 */
@Injectable()
export class PeriodService {
  constructor(private prisma: PrismaService) {}

  async get(tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<PeriodLock> {
    const v = (await tx.appSetting.findUnique({ where: { key: PERIOD_KEY } }))?.value as Partial<PeriodLock> | undefined;
    return { closedThrough: v?.closedThrough ?? null, history: v?.history ?? [] };
  }

  async save(v: PeriodLock, userId: string) {
    const value = v as unknown as Prisma.InputJsonValue;
    await this.prisma.appSetting.upsert({ where: { key: PERIOD_KEY }, create: { key: PERIOD_KEY, value, updatedById: userId }, update: { value, updatedById: userId } });
  }

  isClosed(lock: PeriodLock, date: string | Date) {
    const d = typeof date === 'string' ? date.slice(0, 10) : date.toISOString().slice(0, 10);
    return !!lock.closedThrough && d <= lock.closedThrough;
  }

  /** 409 с понятным текстом, если хотя бы одна дата попадает в закрытый период. */
  async assertOpen(dates: (string | Date | null | undefined)[], what = 'Платёж', tx?: Prisma.TransactionClient) {
    const lock = await this.get(tx);
    if (!lock.closedThrough) return;
    const bad = dates.filter((d): d is string | Date => !!d).find((d) => this.isClosed(lock, d));
    if (bad) {
      const d = typeof bad === 'string' ? bad.slice(0, 10) : bad.toISOString().slice(0, 10);
      throw new ConflictException({
        message: `${what} с датой ${ru(d)} относится к закрытому периоду (закрыт по ${ru(lock.closedThrough)}). Исправления — сторно или исправлением с датой в открытом периоде; при необходимости период может открыть финансист.`,
        code: 'PERIOD_CLOSED', closedThrough: lock.closedThrough,
      });
    }
  }
}
