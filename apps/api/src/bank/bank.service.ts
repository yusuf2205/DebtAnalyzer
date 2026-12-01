import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { BankLine, CurrencyCode, Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { dec, supplierExactKey, supplierMatchKey } from '@pf/shared';
import { readXlsx } from '@pf/shared/import';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/types';
import { PeriodService } from '../period/period.service';
import { PrismaService } from '../prisma/prisma.service';
import { contractCore, parseStatement, purposeMentions } from './bank-parse';

const DAY = 86400_000;
const days = (a: Date, b: Date) => Math.abs(a.getTime() - b.getTime()) / DAY;
type Tx = Prisma.TransactionClient | PrismaService;

/** Статусы строки: MATCHED — учтено; UNMATCHED — в учёте нет; IGNORED — не про договоры; CREATED — по строке создан платёж; DUPLICATE — та же операция уже была в другой выписке. */
export const LINE_LABEL: Record<string, string> = { MATCHED: 'учтено', UNMATCHED: 'нет в учёте', IGNORED: 'не относится к договорам', CREATED: 'создан платёж', DUPLICATE: 'уже было в другой выписке' };

/**
 * Сверка с банковской выпиской. Выписка ничего не меняет в учёте сама: она показывает, что списано в банке и не учтено
 * (ни платежом приложения, ни приростом «Оплачено» из таблицы), и что учтено, но в банке не найдено.
 */
@Injectable()
export class BankService {
  constructor(private prisma: PrismaService, private audit: AuditService, private period: PeriodService) {}

  async upload(u: AuthUser, file: { buffer: Buffer; originalname: string }, currency: CurrencyCode, ip: string | null) {
    if (!/\.xlsx$/i.test(file.originalname) || !(file.buffer[0] === 0x50 && file.buffer[1] === 0x4b)) throw new BadRequestException('Нужен файл Excel (.xlsx). Выгрузите выписку из банк-клиента в Excel.');
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    if (await this.prisma.bankStatement.findFirst({ where: { sha256 } })) throw new ConflictException('Эта выписка уже загружена');
    let parsed;
    try { parsed = parseStatement(await readXlsx(file.buffer)); } catch (e) { throw new BadRequestException((e as Error).message); }
    if (!parsed.rows.length) throw new BadRequestException(`В выписке нет списаний${parsed.skippedIncoming ? ` (только поступления: ${parsed.skippedIncoming})` : ''}`);
    const known = new Map((await this.prisma.bankLine.findMany({ where: { fingerprint: { in: parsed.rows.map((r) => r.fingerprint) } }, select: { fingerprint: true, statementId: true } })).map((x) => [x.fingerprint, x.statementId]));
    const st = await this.prisma.bankStatement.create({
      data: { filename: file.originalname.slice(0, 200), sha256, accountNo: parsed.accountNo, currency, periodFrom: parsed.periodFrom ? new Date(parsed.periodFrom) : null, periodTo: parsed.periodTo ? new Date(parsed.periodTo) : null, uploadedById: u.id },
    });
    await this.prisma.bankLine.createMany({
      data: parsed.rows.map((r) => ({
        statementId: st.id, rowNumber: r.rowNumber, fingerprint: r.fingerprint, date: new Date(r.date), amount: r.amount, currency, counterparty: r.counterparty?.slice(0, 300) ?? null,
        inn: r.inn, purpose: r.purpose?.slice(0, 1000) ?? null, docNo: r.docNo?.slice(0, 60) ?? null, status: known.has(r.fingerprint) ? 'DUPLICATE' : 'UNMATCHED',
        note: known.has(r.fingerprint) ? 'та же операция есть в ранее загруженной выписке' : null,
      })),
    });
    const lines = await this.prisma.bankLine.findMany({ where: { statementId: st.id, status: 'UNMATCHED' }, orderBy: { rowNumber: 'asc' } });
    for (const l of lines) await this.match(l);
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'bank.upload', entity: 'BankStatement', entityId: st.id, meta: { filename: st.filename, lines: parsed.rows.length, skippedIncoming: parsed.skippedIncoming, columns: parsed.columns }, ip });
    return { id: st.id, lines: parsed.rows.length, skippedIncoming: parsed.skippedIncoming, duplicates: [...parsed.rows].filter((r) => known.has(r.fingerprint)).length, columns: parsed.columns };
  }

  /** Контрагент по ИНН, затем по точному написанию (с учётом алиасов), затем по нечёткому ключу — только если он однозначен. */
  private async findSupplier(l: Pick<BankLine, 'inn' | 'counterparty'>) {
    if (l.inn) { const s = await this.prisma.supplier.findFirst({ where: { taxId: l.inn, status: 'ACTIVE' } }); if (s) return s.id; }
    if (!l.counterparty) return null;
    const a = await this.prisma.supplierAlias.findUnique({ where: { exactKey: supplierExactKey(l.counterparty) } });
    if (a) return a.supplierId;
    const key = supplierMatchKey(l.counterparty);
    if (key.length < 4) return null;
    const all = await this.prisma.supplier.findMany({ where: { status: 'ACTIVE' }, select: { id: true, name: true } });
    const hits = all.filter((s) => supplierMatchKey(s.name) === key);
    return hits.length === 1 ? hits[0]!.id : null;
  }

  /** Сопоставление одной строки: договор, затем учёт (платёж приложения или прирост «Оплачено» из таблицы). */
  async match(l: BankLine, tx: Tx = this.prisma) {
    const supplierId = l.supplierId ?? (await this.findSupplier(l));
    let contractId = l.contractId;
    if (!contractId && supplierId) {
      const cs = await tx.contract.findMany({ where: { supplierId, status: 'ACTIVE', currency: l.currency }, select: { id: true, number: true } });
      const named = cs.filter((c) => { const core = contractCore(c.number); return core && purposeMentions(l.purpose, core); });
      contractId = named.length === 1 ? named[0]!.id : cs.length === 1 ? cs[0]!.id : null;
    }
    const usedPayments = new Set((await tx.bankLine.findMany({ where: { paymentId: { not: null }, id: { not: l.id } }, select: { paymentId: true } })).map((x) => x.paymentId!));
    const usedSheet = new Set((await tx.bankLine.findMany({ where: { sheetChangeId: { not: null }, id: { not: l.id } }, select: { sheetChangeId: true } })).map((x) => x.sheetChangeId!.toString()));
    const amount = dec(l.amount.toString());
    const scope = contractId ? { contractId } : supplierId ? { contract: { supplierId } } : null;
    let found: { kind: 'payment' | 'sheet'; paymentId?: string; sheetChangeId?: bigint; contractId: string } | null = null;
    if (scope) {
      const pays = await tx.payment.findMany({ where: { ...scope, kind: 'PAYMENT', status: { in: ['APPROVED', 'PENDING'] }, amount: l.amount, currency: l.currency, paymentDate: { gte: new Date(l.date.getTime() - 7 * DAY), lte: new Date(l.date.getTime() + 7 * DAY) } }, orderBy: { paymentDate: 'asc' } });
      const p = pays.filter((x) => !usedPayments.has(x.id)).sort((a, b) => days(a.paymentDate, l.date) - days(b.paymentDate, l.date))[0];
      if (p) found = { kind: 'payment', paymentId: p.id, contractId: p.contractId };
    }
    if (!found && contractId) {
      // прирост «Оплачено» в таблице на ту же сумму: таблицу обычно правят в день оплаты или в ближайшие дни
      const ch = await tx.sheetChange.findMany({ where: { contractId, kind: 'PAID', revertedAt: null, at: { gte: new Date(l.date.getTime() - 3 * DAY), lte: new Date(l.date.getTime() + 21 * DAY) } }, orderBy: { at: 'asc' } });
      const hit = ch.find((x) => !usedSheet.has(x.id.toString()) && x.fromValue !== null && x.toValue !== null && dec(x.toValue).minus(x.fromValue).equals(amount));
      if (hit) found = { kind: 'sheet', sheetChangeId: hit.id, contractId };
    }
    const data = found
      ? { supplierId, contractId: found.contractId, status: 'MATCHED', matchKind: found.kind, paymentId: found.paymentId ?? null, sheetChangeId: found.sheetChangeId ?? null, note: null }
      : { supplierId, contractId, status: 'UNMATCHED', matchKind: null, paymentId: null, sheetChangeId: null, note: !supplierId ? 'контрагент не найден среди контрагентов приложения' : !contractId ? 'не удалось определить договор — выберите вручную' : 'в учёте нет платежа или прироста «Оплачено» на эту сумму' };
    return tx.bankLine.update({ where: { id: l.id }, data });
  }

  async line(id: string) {
    const l = await this.prisma.bankLine.findUnique({ where: { id } });
    if (!l) throw new NotFoundException('Строка выписки не найдена');
    return l;
  }

  async setContract(u: AuthUser, id: string, contractId: string, ip: string | null) {
    const l = await this.line(id);
    if (['CREATED', 'DUPLICATE'].includes(l.status)) throw new BadRequestException('По этой строке уже всё решено');
    const c = await this.prisma.contract.findUnique({ where: { id: contractId } });
    if (!c) throw new BadRequestException('Договор не найден');
    if (c.currency !== l.currency) throw new BadRequestException(`Валюта договора (${c.currency}) не совпадает с валютой выписки (${l.currency})`);
    const r = await this.match({ ...l, contractId: c.id, supplierId: c.supplierId, status: 'UNMATCHED' });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'bank.set_contract', entity: 'BankLine', entityId: id, after: { contractId, status: r.status }, ip });
    return r;
  }

  /** Решение по строке вручную: «не относится к договорам», «учтено» (например, оплачено до подключения синхронизации) или вернуть на сверку. */
  async resolve(u: AuthUser, id: string, action: 'ignore' | 'accept' | 'reopen', note: string | undefined, ip: string | null) {
    const l = await this.line(id);
    if (l.status === 'CREATED') throw new BadRequestException('По строке создан платёж — исправляйте сам платёж');
    let r: BankLine;
    if (action === 'reopen') r = await this.match({ ...l, status: 'UNMATCHED', paymentId: null, sheetChangeId: null });
    else {
      if (action === 'accept' && !l.contractId) throw new BadRequestException('Сначала выберите договор');
      r = await this.prisma.bankLine.update({ where: { id }, data: { status: action === 'ignore' ? 'IGNORED' : 'MATCHED', matchKind: action === 'accept' ? 'manual' : null, note: note || (action === 'ignore' ? 'не относится к договорам' : 'учтено (отмечено вручную)'), resolvedById: u.id, resolvedAt: new Date() } });
    }
    await this.audit.log({ userId: u.id, userEmail: u.email, action: `bank.${action}`, entity: 'BankLine', entityId: id, before: { status: l.status }, after: { status: r.status, note: r.note }, ip });
    return r;
  }

  /** Создать по строке платёж (на подтверждение, как обычный): дата, сумма и документ — из выписки. */
  async createPayment(u: AuthUser, id: string, ip: string | null) {
    const l = await this.line(id);
    if (l.status !== 'UNMATCHED') throw new BadRequestException('Платёж создаётся только по строке, которой нет в учёте');
    if (!l.contractId) throw new BadRequestException('Сначала выберите договор');
    const c = await this.prisma.contract.findUniqueOrThrow({ where: { id: l.contractId } });
    if (c.status !== 'ACTIVE') throw new BadRequestException('Договор в архиве');
    await this.period.assertOpen([l.date]);
    const out = await this.prisma.$transaction(async (tx) => {
      const fresh = await tx.bankLine.findUniqueOrThrow({ where: { id } });
      if (fresh.status !== 'UNMATCHED') throw new ConflictException('Строку уже обработали — обновите страницу');
      const p = await tx.payment.create({
        data: {
          contractId: c.id, paymentDate: l.date, amount: l.amount, currency: c.currency, kind: 'PAYMENT', status: 'PENDING', submittedAt: new Date(), bankDocument: l.docNo ? `п/п № ${l.docNo}` : 'банковская выписка',
          comment: `Из банковской выписки${l.purpose ? `: ${l.purpose.slice(0, 900)}` : ''}`, createdById: u.id, idempotencyKey: randomUUID(),
        },
      });
      await tx.bankLine.update({ where: { id }, data: { status: 'CREATED', paymentId: p.id, matchKind: 'payment', note: 'платёж создан и передан на подтверждение', resolvedById: u.id, resolvedAt: new Date() } });
      await this.audit.log({ userId: u.id, userEmail: u.email, action: 'payment.create', entity: 'Payment', entityId: p.id, after: p, meta: { fromBankLine: id }, ip }, tx);
      return p;
    });
    return { paymentId: out.id };
  }

  /** Обратная сторона: учтённое в приложении и в таблице за период выписки, чего в выписке нет. */
  async missingInBank(statementId: string) {
    const st = await this.prisma.bankStatement.findUnique({ where: { id: statementId } });
    if (!st || !st.periodFrom || !st.periodTo) return { payments: [], sheet: [] };
    const linkedPay = new Set((await this.prisma.bankLine.findMany({ where: { paymentId: { not: null } }, select: { paymentId: true } })).map((x) => x.paymentId!));
    const linkedSheet = new Set((await this.prisma.bankLine.findMany({ where: { sheetChangeId: { not: null } }, select: { sheetChangeId: true } })).map((x) => x.sheetChangeId!.toString()));
    const pays = await this.prisma.payment.findMany({ where: { kind: 'PAYMENT', status: 'APPROVED', currency: st.currency, paymentDate: { gte: st.periodFrom, lte: st.periodTo } }, include: { contract: { select: { id: true, number: true, supplier: { select: { name: true } } } } }, orderBy: { paymentDate: 'asc' }, take: 500 });
    const sheet = await this.prisma.sheetChange.findMany({ where: { kind: 'PAID', revertedAt: null, at: { gte: st.periodFrom, lte: new Date(st.periodTo.getTime() + DAY) } }, orderBy: { at: 'asc' }, take: 500 });
    const cur = new Map((await this.prisma.contract.findMany({ where: { id: { in: sheet.map((s) => s.contractId!).filter(Boolean) } }, select: { id: true, currency: true } })).map((c) => [c.id, c.currency]));
    return {
      payments: pays.filter((p) => !linkedPay.has(p.id)).map((p) => ({ id: p.id, date: p.paymentDate.toISOString().slice(0, 10), amount: p.amount.toFixed(2), currency: p.currency, contract: { id: p.contract.id, number: p.contract.number }, supplier: p.contract.supplier.name })),
      sheet: sheet.filter((s) => !linkedSheet.has(s.id.toString()) && s.contractId && cur.get(s.contractId) === st.currency && s.fromValue && s.toValue && dec(s.toValue).gt(s.fromValue))
        .map((s) => ({ id: s.id.toString(), at: s.at, delta: dec(s.toValue!).minus(s.fromValue!).toFixed(2), currency: st.currency, contractId: s.contractId, contractNo: s.contractNo, supplier: s.supplierName })),
    };
  }
}
