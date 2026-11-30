import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CurrencyCode } from '@pf/shared';
import type { Issue, ParsedRow } from '@pf/shared/import';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/types';
import { ImportsService } from '../imports/imports.service';
import { PrismaService } from '../prisma/prisma.service';

/** Проблемы, которые стоит показать человеку. Шумные замечания (вариант написания валюты, текст в ячейке недели…) не показываем. */
export const DQ_LABEL: Record<string, string> = {
  DEBT_MISMATCH: 'Долг в таблице не равен «Сумма − Оплачено»',
  DUPLICATE_ROW: 'Повторяющаяся строка',
  OVERPAID: 'Оплачено больше суммы договора',
  PAID_FORMULA: 'Формула в «Оплачено»',
  PAID_NON_NUMERIC: '«Оплачено» — не число',
  NEGATIVE_AMOUNT: 'Отрицательная сумма',
  WEEK_NON_NUMERIC: 'Не число в плане по неделям',
  CONTRACT_DATE_AMBIGUOUS: 'Неоднозначная дата договора',
  AMOUNT_PRECISION: 'Больше двух знаков после запятой',
  FORMULA_NO_CACHE: 'Формула без значения',
  EXCEL_ERROR_CELL: 'Ошибка в ячейке (#ЗНАЧ!, #ДЕЛ/0! …)',
};
const CURRENCY_CODES = new Set(['MISSING_CURRENCY', 'UNKNOWN_CURRENCY']);

type Item = {
  identityKey: string; code: string; label: string; rowNumber: number; cell: string | null; message: string; original: string | null;
  supplier: string | null; contractNo: string | null; amount: string | null; currency: string | null; contractId: string | null;
  ack: { at: Date; note: string | null } | null;
};

/**
 * «Качество данных»: что из реестра не попало в приложение (заблокированные строки) и что в самой таблице выглядит подозрительно.
 * Источник — последний сохранённый импорт каждого листа (это то, что сейчас лежит в приложении).
 */
@Injectable()
export class DataQualityService {
  constructor(private prisma: PrismaService, private audit: AuditService, private imports: ImportsService) {}

  /** Последний сохранённый импорт каждого листа. */
  private async currentBatches() {
    const all = await this.prisma.importBatch.findMany({ where: { status: 'COMMITTED' }, orderBy: { committedAt: 'desc' }, select: { id: true, sheetName: true, sourceId: true, committedAt: true, filename: true, planYear: true, extras: true } });
    const seen = new Set<string>();
    return all.filter((b) => { const k = b.sheetName ?? ''; if (seen.has(k)) return false; seen.add(k); return true; });
  }

  async overview() {
    const batches = await this.currentBatches();
    const rows = batches.length ? await this.prisma.importRow.findMany({ where: { batchId: { in: batches.map((b) => b.id) } }, orderBy: { rowNumber: 'asc' } }) : [];
    const parsed = rows.map((r) => ({ batchId: r.batchId, d: r.data as unknown as ParsedRow }));
    const keys = [...new Set(parsed.map((p) => p.d.identityKey))];
    const [contracts, acks, fixes, sources] = await Promise.all([
      this.prisma.contract.findMany({ where: { identityKey: { in: keys } }, select: { id: true, identityKey: true } }),
      this.prisma.dataIssueAck.findMany({ where: { identityKey: { in: keys } } }),
      this.prisma.currencyFix.findMany({ where: { identityKey: { in: keys } } }),
      this.prisma.googleSource.findMany({ select: { id: true, spreadsheetId: true, name: true } }),
    ]);
    const cid = new Map(contracts.map((c) => [c.identityKey, c.id]));
    const ackBy = new Map(acks.map((a) => [`${a.identityKey}|${a.code}`, a]));
    const fixBy = new Map(fixes.map((f) => [f.identityKey, f]));
    const srcBy = new Map(sources.map((s) => [s.id, s]));

    const blocked = parsed.filter((p) => p.d.status === 'BLOCKED').map(({ batchId, d }) => {
      const errors = d.issues.filter((i) => i.severity === 'error');
      return {
        batchId, identityKey: d.identityKey, rowNumber: d.rowNumber, supplier: d.supplierDisplay, contractNo: d.contractNoRaw, goods: d.goods,
        amount: d.amount, currencyRaw: d.currencyRaw, reasons: errors.map((i) => i.message),
        /** валюту можно выбрать прямо здесь, если это единственная причина блокировки */
        currencyFixable: errors.length > 0 && errors.every((i) => CURRENCY_CODES.has(i.code)) && !!d.supplierExactKey && !!d.amount,
        fix: fixBy.get(d.identityKey)?.currency ?? null,
      };
    });

    const issues: Item[] = [];
    for (const { d } of parsed) {
      const add = (i: Pick<Issue, 'code' | 'message' | 'cell' | 'original'>) => {
        const a = ackBy.get(`${d.identityKey}|${i.code}`);
        issues.push({
          identityKey: d.identityKey, code: i.code, label: DQ_LABEL[i.code] ?? i.code, rowNumber: d.rowNumber, cell: i.cell ?? null, message: i.message, original: i.original ?? null,
          supplier: d.supplierDisplay, contractNo: d.contractNoRaw, amount: d.amount, currency: d.currency, contractId: cid.get(d.identityKey) ?? null,
          ack: a ? { at: a.at, note: a.note } : null,
        });
      };
      const seenCodes = new Set<string>();
      for (const i of d.issues) if (DQ_LABEL[i.code] && i.severity !== 'error' && !seenCodes.has(i.code)) { seenCodes.add(i.code); add(i); }
      if (d.status === 'DUPLICATE' && !seenCodes.has('DUPLICATE_ROW')) add({ code: 'DUPLICATE_ROW', message: `Строка повторяет строку ${d.duplicateOfRow ?? '?'} — не загружена`, cell: undefined, original: undefined });
    }
    const open = issues.filter((i) => !i.ack);
    const byCode: Record<string, { label: string; open: number; total: number }> = {};
    for (const i of issues) { const e = (byCode[i.code] ??= { label: i.label, open: 0, total: 0 }); e.total++; if (!i.ack) e.open++; }

    return {
      batches: batches.map((b) => ({ id: b.id, sheetName: b.sheetName, committedAt: b.committedAt, filename: b.filename, spreadsheetId: b.sourceId ? srcBy.get(b.sourceId)?.spreadsheetId ?? null : null })),
      blocked, issues, byCode,
      counts: { blocked: blocked.length, blockedFixable: blocked.filter((b) => b.currencyFixable).length, openIssues: open.length },
    };
  }

  /** Лёгкая сводка для Dashboard и меню. */
  async summary() {
    const o = await this.overview();
    return o.counts;
  }

  /**
   * Выбрать валюту для строки без валюты: правило запоминается (следующие синхронизации применят его сами),
   * договор создаётся сразу — тем же кодом, что и при импорте. При включённой записи в таблицу валюта появится и там.
   */
  async fixCurrency(input: { batchId: string; rowNumber: number; currency: CurrencyCode }, user: AuthUser, ip: string | null) {
    const batch = await this.prisma.importBatch.findUnique({ where: { id: input.batchId } });
    if (!batch || batch.status !== 'COMMITTED') throw new NotFoundException('Импорт не найден');
    const current = (await this.currentBatches()).find((b) => b.id === batch.id);
    if (!current) throw new ConflictException('Этот импорт уже не последний для листа — обновите страницу');
    const rowDb = await this.prisma.importRow.findUnique({ where: { batchId_rowNumber: { batchId: batch.id, rowNumber: input.rowNumber } } });
    if (!rowDb) throw new NotFoundException('Строка не найдена');
    const d = rowDb.data as unknown as ParsedRow;
    if (d.status !== 'BLOCKED') throw new ConflictException('Строка уже загружена');
    const errors = d.issues.filter((i) => i.severity === 'error');
    if (!errors.every((i) => CURRENCY_CODES.has(i.code)) || !d.amount || !d.supplierExactKey) {
      throw new BadRequestException(`Строку нельзя загрузить выбором валюты: ${errors.filter((i) => !CURRENCY_CODES.has(i.code)).map((i) => i.message).join('; ') || 'нет суммы или контрагента'}. Исправьте её в таблице.`);
    }

    const issues = d.issues.filter((i) => !CURRENCY_CODES.has(i.code));
    issues.push({ code: 'CURRENCY_MANUAL', severity: 'info', row: d.rowNumber, message: `Валюта задана вручную: ${input.currency}`, original: d.currencyRaw ?? '' });
    const hasWarn = issues.some((i) => i.severity === 'warning' && i.code !== 'DUPLICATE_ROW');
    const fixed: ParsedRow = { ...d, currency: input.currency, issues, status: hasWarn ? 'WARNING' : 'OK' };

    await this.prisma.currencyFix.upsert({
      where: { identityKey: d.identityKey },
      create: { identityKey: d.identityKey, currency: input.currency, sheetName: batch.sheetName, rowNumber: d.rowNumber, setById: user.id },
      update: { currency: input.currency, rowNumber: d.rowNumber, setById: user.id, setAt: new Date() },
    });
    await this.prisma.importRow.update({ where: { id: rowDb.id }, data: { status: fixed.status, data: fixed as unknown as Prisma.InputJsonValue } });
    let contractId = (await this.prisma.contract.findUnique({ where: { identityKey: d.identityKey }, select: { id: true } }))?.id ?? null;
    if (!contractId) {
      await this.imports.commitRows(batch.id, [fixed], batch.extras, batch.planYear ?? new Date().getFullYear(), user);
      contractId = (await this.prisma.contract.findUnique({ where: { identityKey: d.identityKey }, select: { id: true } }))?.id ?? null;
    }
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'data.currency_fix', entity: 'Contract', entityId: contractId ?? d.identityKey, after: { currency: input.currency }, meta: { batchId: batch.id, row: d.rowNumber, supplier: d.supplierDisplay, contractNo: d.contractNoRaw, amount: d.amount }, ip });
    return { contractId };
  }

  async ack(input: { identityKey: string; code: string; note?: string }, user: AuthUser, ip: string | null) {
    if (!DQ_LABEL[input.code]) throw new BadRequestException('Неизвестный тип проблемы');
    await this.prisma.dataIssueAck.upsert({
      where: { identityKey_code: { identityKey: input.identityKey, code: input.code } },
      create: { identityKey: input.identityKey, code: input.code, note: input.note ?? null, byId: user.id },
      update: { note: input.note ?? null, byId: user.id, at: new Date() },
    });
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'data.issue_ack', entity: 'DataIssue', entityId: `${input.identityKey}|${input.code}`, meta: { note: input.note ?? null }, ip });
    return { ok: true };
  }

  async unack(input: { identityKey: string; code: string }, user: AuthUser, ip: string | null) {
    await this.prisma.dataIssueAck.deleteMany({ where: { identityKey: input.identityKey, code: input.code } });
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'data.issue_unack', entity: 'DataIssue', entityId: `${input.identityKey}|${input.code}`, ip });
    return { ok: true };
  }
}
