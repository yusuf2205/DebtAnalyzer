import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { dec } from '@pf/shared';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/types';
import { PrismaService } from '../prisma/prisma.service';
import { MONTH } from './live-sync.service';

const norm = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
const sameMoney = (a: unknown, b: unknown) => { const x = norm(a), y = norm(b); if (!x && !y) return true; if (!x || !y) return false; return dec(x).eq(dec(y)); };

/** Подпись поля в журнале -> поле договора. */
const FIELD: Record<string, 'project' | 'goods' | 'number' | 'executor' | 'notes' | 'amount' | 'currency'> = {
  'Проект': 'project', 'Товар': 'goods', 'Номер договора': 'number', 'Исполнитель': 'executor', 'Примечание': 'notes', 'Сумма договора': 'amount', 'Валюта': 'currency',
};

/** Действия по записям «Изменений из Google»: вернуть значение как было и отправить в архив договор, строку которого удалили в таблице. */
@Injectable()
export class SheetActionsService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  private async load(id: string) {
    const ch = await this.prisma.sheetChange.findUnique({ where: { id: BigInt(id) } });
    if (!ch) throw new NotFoundException('Запись не найдена');
    return ch;
  }

  /**
   * Вернуть как было: значение в приложении возвращается к тому, что было до правки в таблице.
   * Только если с тех пор значение никто не менял (иначе можно затереть более свежую правку).
   * Таблица: при включённой записи «Приложение → таблица» значение уйдёт туда через пару секунд; без записи — останется в таблице,
   * но приложение его больше не примет (в таблице оно с прошлого раза не менялось).
   */
  async revert(id: string, user: AuthUser, ip: string | null) {
    const ch = await this.load(id);
    if (ch.revertedAt) throw new ConflictException('Изменение уже отменено');
    if (!ch.contractId) throw new BadRequestException('Изменение не относится к договору');
    if (ch.kind === 'PAID') throw new BadRequestException('Оплату так не вернуть: исправьте «Оплачено» в таблице или проведите корректировку платежом — так сохраняется история денег.');
    if (ch.kind !== 'FIELD' && ch.kind !== 'PLAN') throw new BadRequestException('Это изменение нельзя отменить: для новой строки — архив договора, для удалённой — «В архив».');
    if (ch.note?.startsWith('НЕ применено')) throw new BadRequestException('Это изменение не применялось — отменять нечего.');
    const c = await this.prisma.contract.findUnique({ where: { id: ch.contractId } });
    if (!c) throw new NotFoundException('Договор не найден');
    const stale = () => new ConflictException('Значение уже изменено после этого — откройте договор и поправьте вручную.');

    if (ch.kind === 'FIELD') {
      const key = FIELD[ch.field ?? ''];
      if (!key) throw new BadRequestException('Это поле нельзя вернуть автоматически');
      const cur = (c as any)[key];
      if (key === 'amount' ? !sameMoney(cur?.toString(), ch.toValue) : norm(cur) !== norm(ch.toValue)) throw stale();
      let value: unknown = ch.fromValue === null || ch.fromValue === '' ? null : ch.fromValue;
      if (key === 'amount') { if (value === null) throw new BadRequestException('Нет прежней суммы'); value = new Prisma.Decimal(String(value)); }
      if (key === 'currency') {
        if (value === null) throw new BadRequestException('Нет прежней валюты');
        if (await this.prisma.payment.count({ where: { contractId: c.id, status: { in: ['PENDING', 'APPROVED'] } } })) throw new ConflictException('По договору есть платежи — смену валюты решайте в «Сверке».');
      }
      await this.prisma.$transaction(async (tx) => {
        await tx.contract.update({ where: { id: c.id }, data: { [key]: value } });
        await tx.sheetChange.update({ where: { id: ch.id }, data: { revertedAt: new Date(), revertedById: user.id, seenAt: ch.seenAt ?? new Date(), seenById: ch.seenById ?? user.id } });
        await this.audit.log({ userId: user.id, userEmail: user.email, action: 'sheet.revert', entity: 'Contract', entityId: c.id, before: { [key]: ch.toValue }, after: { [key]: ch.fromValue }, meta: { changeId: ch.id.toString(), field: ch.field }, ip }, tx);
      });
      return { ok: true };
    }

    // PLAN: «План <мес> W<n>»
    const m = /^План (\S+) W([1-4])$/.exec(ch.field ?? '');
    const month = m ? MONTH.indexOf(m[1]!) + 1 : 0;
    if (!m || month < 1) throw new BadRequestException('Не удалось определить неделю плана');
    const week = Number(m[2]) as 1 | 2 | 3 | 4;
    const src = await this.prisma.googleSource.findUnique({ where: { id: ch.sourceId }, select: { planYear: true } });
    const year = src?.planYear ?? ch.at.getFullYear();
    const entry = await this.prisma.planEntry.findFirst({ where: { contractId: c.id, year, month, week } });
    if (!sameMoney(entry?.amount.toString(), ch.toValue)) throw stale();
    await this.prisma.$transaction(async (tx) => {
      if (ch.fromValue === null) { if (entry) await tx.planEntry.delete({ where: { id: entry.id } }); }
      else if (entry) await tx.planEntry.update({ where: { id: entry.id }, data: { amount: ch.fromValue, source: 'MANUAL' } });
      else await tx.planEntry.create({ data: { contractId: c.id, year, month, week, amount: ch.fromValue, currency: c.currency, source: 'MANUAL' } });
      await tx.sheetChange.update({ where: { id: ch.id }, data: { revertedAt: new Date(), revertedById: user.id, seenAt: ch.seenAt ?? new Date(), seenById: ch.seenById ?? user.id } });
      await this.audit.log({ userId: user.id, userEmail: user.email, action: 'sheet.revert', entity: 'Contract', entityId: c.id, before: { [ch.field!]: ch.toValue }, after: { [ch.field!]: ch.fromValue }, meta: { changeId: ch.id.toString(), year }, ip }, tx);
    });
    return { ok: true };
  }

  /** Строку удалили в таблице -> договор в архив (из долгов и отчётов уходит, история сохраняется, можно вернуть). */
  async archiveRemoved(id: string, user: AuthUser, ip: string | null) {
    if (!user.permissions.includes('contracts.archive')) throw new ForbiddenException('Нет права архивировать договоры');
    const ch = await this.load(id);
    if (ch.kind !== 'ROW_REMOVED' || !ch.contractId) throw new BadRequestException('В архив из журнала отправляется только договор удалённой строки');
    const c = await this.prisma.contract.findUnique({ where: { id: ch.contractId } });
    if (!c) throw new NotFoundException('Договор не найден');
    await this.prisma.$transaction(async (tx) => {
      if (c.status !== 'ARCHIVED') {
        await tx.contract.update({ where: { id: c.id }, data: { status: 'ARCHIVED' } });
        await this.audit.log({ userId: user.id, userEmail: user.email, action: 'contract.archive', entity: 'Contract', entityId: c.id, before: { status: c.status }, after: { status: 'ARCHIVED' }, meta: { reason: 'строка удалена в Google Sheets', changeId: ch.id.toString() }, ip }, tx);
      }
      await tx.sheetChange.update({ where: { id: ch.id }, data: { resolution: 'договор отправлен в архив', seenAt: ch.seenAt ?? new Date(), seenById: ch.seenById ?? user.id } });
    });
    return { ok: true };
  }
}
