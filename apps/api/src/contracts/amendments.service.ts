import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { dec, money } from '@pf/shared';
import { AuditService } from '../audit/audit.service';
import { contractDebt, netPaidMap } from '../common/metrics';
import { PrismaService } from '../prisma/prisma.service';
import { fmtAmount, fmtDateRu } from '../memos/memo-format';

export interface AmendmentInput {
  number?: string | null;
  date?: string | null;          // YYYY-MM-DD
  /** Новая сумма договора после соглашения */
  amount?: string | null;
  /** Или изменение суммы (+/−) */
  delta?: string | null;
  note?: string | null;
  documentId?: string | null;
  /** Новый график оплаты из соглашения (заменяет прежний) */
  paymentTerms?: { percent: number; label: string | null }[] | null;
  /** Сумма становится меньше уже оплаченного — подтверждено (будет переплата) */
  confirmOverpaid?: boolean;
}

const title = (number: string | null | undefined, date: Date | string | null | undefined) => {
  const d = date ? (typeof date === 'string' ? date : date.toISOString().slice(0, 10)) : null;
  return `Доп. согл.${number ? ` №${number}` : ''}${d ? ` от ${fmtDateRu(d)}` : ''}`;
};

/**
 * Доп. соглашения к договорам и спецификациям. Соглашение меняет сумму договора сразу: долг, статус оплаты, цвет строки
 * в Google Таблице, сумма в таблице и расчёт служебных записок пересчитываются от новой суммы. В «Примечание» договора
 * (и в таблицу) дописывается строка «Доп. согл. №2 от 10.01.2027: сумма 100 000 → 120 000». Цепочка изменений видна в карточке.
 */
@Injectable()
export class AmendmentsService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  async list(contractId: string) {
    const rows = await this.prisma.contractAmendment.findMany({ where: { contractId }, orderBy: { createdAt: 'asc' } });
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: rows.flatMap((r) => [r.createdById, r.cancelledById]).filter(Boolean) as string[] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
    const docs = new Map((await this.prisma.contractDocument.findMany({ where: { id: { in: rows.map((r) => r.documentId).filter(Boolean) as string[] }, deletedAt: null }, select: { id: true, filename: true } })).map((d) => [d.id, d.filename]));
    const live = rows.filter((r) => !r.cancelledAt);
    const lastId = live.at(-1)?.id ?? null;
    return rows.map((r) => ({
      id: r.id, number: r.number, date: r.date ? r.date.toISOString().slice(0, 10) : null,
      amountBefore: r.amountBefore.toFixed(2), amountAfter: r.amountAfter.toFixed(2), delta: r.amountAfter.minus(r.amountBefore).toFixed(2),
      note: r.note, document: r.documentId && docs.has(r.documentId) ? { id: r.documentId, filename: docs.get(r.documentId)! } : null,
      createdBy: r.createdById ? users.get(r.createdById) ?? null : null, createdAt: r.createdAt,
      cancelledAt: r.cancelledAt, cancelledBy: r.cancelledById ? users.get(r.cancelledById) ?? null : null,
      canCancel: r.id === lastId,
    }));
  }

  /** Сколько оплачено по договору (начальная оплата + подтверждённые платежи приложения). */
  async paidOf(contractId: string) {
    const c = await this.prisma.contract.findUniqueOrThrow({ where: { id: contractId } });
    return contractDebt({ amount: c.amount, openingPaid: c.openingPaid, currency: c.currency, newPaid: (await netPaidMap(this.prisma, [c.id])).get(c.id) }).totalPaid;
  }

  /** Проверка без записи (те же ошибки, что и у add) — например, до того как прикрепить файл соглашения. */
  async validate(contractId: string, d: AmendmentInput) {
    await this.prepare(contractId, d);
  }

  private async prepare(contractId: string, d: AmendmentInput) {
    const c = await this.prisma.contract.findUnique({ where: { id: contractId } });
    if (!c) throw new NotFoundException('Договор не найден');
    if (c.status === 'ARCHIVED') throw new BadRequestException('Договор в архиве: сначала восстановите его');
    const hasAmount = d.amount !== undefined && d.amount !== null && d.amount !== '';
    const hasDelta = d.delta !== undefined && d.delta !== null && d.delta !== '';
    if (hasAmount === hasDelta) throw new BadRequestException('Укажите новую сумму договора или на сколько она меняется');
    const after = money(hasAmount ? dec(d.amount!) : dec(c.amount.toString()).plus(dec(d.delta!)));
    if (after.lte(0)) throw new BadRequestException('Сумма договора после соглашения должна быть больше нуля');
    if (d.documentId && !(await this.prisma.contractDocument.count({ where: { id: d.documentId, contractId, deletedAt: null } }))) throw new BadRequestException('Файл соглашения не найден в документах этого договора');
    const paid = await this.paidOf(contractId);
    if (after.lt(paid) && !d.confirmOverpaid) {
      throw new ConflictException(`После соглашения сумма ${fmtAmount(after.toFixed(2))} ${c.currency} меньше уже оплаченного (${fmtAmount(money(paid).toFixed(2))}) — будет переплата ${fmtAmount(money(paid.minus(after)).toFixed(2))}. Подтвердите, если это верно.`);
    }
    return { c, after, paid };
  }

  async add(contractId: string, d: AmendmentInput, who: { id: string; email: string }, ip: string | null, via: 'web' | 'doc-bot' = 'web') {
    const { c, after, paid } = await this.prepare(contractId, d);
    const before = c.amount;
    const line = `${title(d.number, d.date)}: сумма ${fmtAmount(before.toFixed(2))} → ${fmtAmount(after.toFixed(2))} ${c.currency}`;
    const notes = [c.notes, line].filter(Boolean).join('\n').slice(-4000);
    const terms = d.paymentTerms?.length ? (d.paymentTerms as unknown as Prisma.InputJsonValue) : undefined;
    const a = await this.prisma.$transaction(async (tx) => {
      const row = await tx.contractAmendment.create({ data: { contractId, number: d.number?.trim() || null, date: d.date ? new Date(d.date) : null, amountBefore: before, amountAfter: after.toFixed(2), note: d.note?.trim() || null, documentId: d.documentId ?? null, createdById: who.id } });
      await tx.contract.update({ where: { id: contractId }, data: { amount: after.toFixed(2), notes, ...(terms ? { paymentTerms: terms } : {}) } });
      return row;
    });
    await this.audit.log({
      userId: who.id, userEmail: who.email, action: 'contract.amendment', entity: 'Contract', entityId: contractId, ip,
      before: { amount: before.toFixed(2) }, after: { amount: after.toFixed(2) },
      meta: { amendmentId: a.id, number: a.number, date: d.date ?? null, termsReplaced: !!terms, via, reason: line },
    });
    return { id: a.id, amountBefore: before.toFixed(2), amountAfter: after.toFixed(2), currency: c.currency, overpaid: after.lt(paid) ? money(paid.minus(after)).toFixed(2) : null, line };
  }

  /** Отменить последнее соглашение: сумма возвращается к прежней (если её с тех пор не меняли вручную). */
  async cancel(contractId: string, amendmentId: string, who: { id: string; email: string }, ip: string | null) {
    const live = await this.prisma.contractAmendment.findMany({ where: { contractId, cancelledAt: null }, orderBy: { createdAt: 'asc' } });
    const a = live.find((x) => x.id === amendmentId);
    if (!a) throw new NotFoundException('Соглашение не найдено или уже отменено');
    if (live.at(-1)!.id !== a.id) throw new BadRequestException('Отменить можно только последнее соглашение');
    const c = await this.prisma.contract.findUniqueOrThrow({ where: { id: contractId } });
    if (!c.amount.equals(a.amountAfter)) throw new ConflictException(`Сумма договора с тех пор изменилась (${fmtAmount(c.amount.toFixed(2))}) — исправьте её в карточке вручную`);
    const line = `${title(a.number, a.date)} отменено: сумма ${fmtAmount(a.amountAfter.toFixed(2))} → ${fmtAmount(a.amountBefore.toFixed(2))} ${c.currency}`;
    await this.prisma.$transaction([
      this.prisma.contractAmendment.update({ where: { id: a.id }, data: { cancelledAt: new Date(), cancelledById: who.id } }),
      this.prisma.contract.update({ where: { id: contractId }, data: { amount: a.amountBefore, notes: [c.notes, line].filter(Boolean).join('\n').slice(-4000) } }),
    ]);
    await this.audit.log({ userId: who.id, userEmail: who.email, action: 'contract.amendment_cancel', entity: 'Contract', entityId: contractId, ip, before: { amount: a.amountAfter.toFixed(2) }, after: { amount: a.amountBefore.toFixed(2) }, meta: { amendmentId: a.id, number: a.number, reason: line } });
    return { amount: a.amountBefore.toFixed(2) };
  }
}
