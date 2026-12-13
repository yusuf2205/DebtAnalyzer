import { Injectable, Logger } from '@nestjs/common';
import type { GoogleSource } from '@prisma/client';
import { dec } from '@pf/shared';
import { analyzeSheet, type LayoutMapping, type ParsedRow, type SheetData } from '@pf/shared/import';
import { AuditService } from '../audit/audit.service';
import { GoogleClient } from '../google/google-client.service';
import { PrismaService } from '../prisma/prisma.service';

const MAX_WRITES = 200;        // больше за один раз без явного подтверждения администратора не пишем (защита при первом включении)
const MAX_APPEND = 50;
const norm = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
const sameMoney = (a: unknown, b: unknown) => { const x = norm(a), y = norm(b); if (!x && !y) return true; if (!x || !y) return dec(x || '0').eq(dec(y || '0')); return dec(x).eq(dec(y)); };
const joinNotes = (r: ParsedRow) => [r.notes, ...r.planNotes].filter(Boolean).join('\n') || null;
const colName = (n: number) => { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };

export interface PushReport {
  at: string; written: number; rowsAppended: number; paidSynced: number;
  skipped: { contract: string | null; field: string; reason: string }[];
  blocked?: { planned: number; limit: number };
  error?: string;
}

type Write = { row: number; col: number; value: string | number | null; label: string; contractId: string; contractNo: string | null; paid?: { newPaid: string; oldOpening: string; paymentIds: string[] } };

/**
 * «Приложение → таблица». Вызывается ПОСЛЕ входящей синхронизации: к этому моменту таблица уже принята в приложение (где её меняли),
 * поэтому всё, что ещё отличается, — это правки приложения, которые нужно перенести в нужные ячейки. Записываются только поля,
 * у которых в таблице нет формулы; новые договоры, созданные в приложении, добавляются строкой в конец таблицы.
 * Данные записываются одним запросом; «эхо» записи при следующей синхронизации не считается изменением из таблицы.
 */
@Injectable()
export class SheetPushService {
  private log = new Logger('SheetPush');
  constructor(private prisma: PrismaService, private audit: AuditService, private client: GoogleClient) {}

  async push(src: GoogleSource, sheets: SheetData[], who: { id: string; email: string }, ip: string | null, o: { force?: boolean; skip?: Set<string> } = {}): Promise<PushReport> {
    const rep: PushReport = { at: new Date().toISOString(), written: 0, rowsAppended: 0, paidSynced: 0, skipped: [] };
    try {
      await this.run(src, sheets, who, ip, o, rep);
    } catch (e) {
      rep.error = String((e as any)?.response?.message ?? (e as Error).message).slice(0, 400);
      this.log.warn(`Запись в таблицу (${src.id}) не удалась: ${rep.error}`);
    }
    await this.prisma.googleSource.update({ where: { id: src.id }, data: { lastPush: rep as unknown as object } }).catch(() => {});
    return rep;
  }

  private async run(src: GoogleSource, sheets: SheetData[], who: { id: string; email: string }, ip: string | null, o: { force?: boolean; skip?: Set<string> }, rep: PushReport) {
    const cred = src.credentialId ? await this.prisma.googleCredential.findUnique({ where: { id: src.credentialId } }) : null;
    if (!cred?.canWrite) throw new Error('Нет права записи в таблицу: подключите Google-аккаунт с разрешением на запись');
    const sheet = sheets.find((s) => s.name === src.sheetName);
    if (!sheet) throw new Error(`Лист «${src.sheetName}» не найден`);
    const last = src.lastBatchId ? await this.prisma.importBatch.findUnique({ where: { id: src.lastBatchId }, select: { mapping: true } }) : null;
    const res = analyzeSheet(sheet, { mapping: (last?.mapping as unknown as LayoutMapping | null) ?? undefined, allSheets: sheets });
    const layout = res.mapping;
    const rowsByKey = new Map(res.rows.map((r) => [r.identityKey, r]));
    const addr = (row: number, col: number) => `${colName(col)}${row}`;
    const hasFormula = (r: ParsedRow, col: number) => !!r.raw[addr(r.rowNumber, col)]?.f;

    const contracts = await this.prisma.contract.findMany({ where: { status: 'ACTIVE' }, include: { supplier: { select: { name: true, taxId: true, aliases: { select: { exactKey: true } } } } } });
    const planYear = src.planYear;
    const plans = await this.prisma.planEntry.findMany({ where: { year: planYear, contractId: { in: contracts.map((c) => c.id) } } });
    const planBy = new Map<string, Map<string, string>>();
    for (const p of plans) { const m = planBy.get(p.contractId) ?? new Map(); m.set(`${p.month}-${p.week}`, p.amount.toFixed(2)); planBy.set(p.contractId, m); }
    const pay = src.writePaid ? await this.prisma.payment.findMany({ where: { status: 'APPROVED', reflectedInOpening: false, contractId: { in: contracts.map((c) => c.id) } } }) : [];
    const payBy = new Map<string, typeof pay>();
    for (const p of pay) payBy.set(p.contractId, [...(payBy.get(p.contractId) ?? []), p]);
    const paidTarget = (c: (typeof contracts)[number]) => {
      const list = payBy.get(c.id) ?? [];
      return { total: list.reduce((a, p) => a.plus(p.signedAmount?.toString() ?? 0), dec(c.openingPaid.toString())), ids: list.map((p) => p.id) };
    };

    // Таблиц может быть несколько: новый договор из приложения добавляется строкой только в одну — основную
    // (первую подключённую с записью), иначе он появился бы в каждой таблице.
    const primary = await this.prisma.googleSource.findFirst({ where: { writeBack: true }, orderBy: { createdAt: 'asc' }, select: { id: true } });
    const mayAppend = primary?.id === src.id;
    const writes: Write[] = [];
    const used = new Set<ParsedRow>();
    const append: (typeof contracts) = [];
    const skip = (c: (typeof contracts)[number], field: string, reason: string) => rep.skipped.push({ contract: c.number, field, reason });

    for (const c of contracts) {
      let row: ParsedRow | undefined = rowsByKey.get(c.identityKey);
      if (!row && c.sourceBatchId === null) {   // договор создан в приложении: ищем его строку (уже записанную, но ещё не «усыновлённую»)
        const keys = new Set(c.supplier.aliases.map((a) => a.exactKey));
        row = res.rows.find((r) => !used.has(r) && r.supplierExactKey && keys.has(r.supplierExactKey) && r.contractNoRaw === c.number && sameMoney(r.amount, c.amount.toString()) && r.currency === c.currency);
      }
      if (!row) { if (mayAppend && c.sourceBatchId === null && src.writeBackAt && c.createdAt >= src.writeBackAt) append.push(c); continue; }   // только созданные ПОСЛЕ включения записи и только в основную таблицу
      used.add(row);
      const w = (key: keyof NonNullable<LayoutMapping['fields']>, label: string, value: string | number | null, extra?: Partial<Write>) => {
        const col = layout.fields[key];
        if (col === undefined) { skip(c, label, 'в таблице нет такой колонки'); return; }
        if (hasFormula(row!, col)) { skip(c, label, 'в ячейке формула — не перезаписываю'); return; }
        writes.push({ row: row!.rowNumber, col, value, label, contractId: c.id, contractNo: c.number, ...extra });
      };
      const text = (key: 'project' | 'goods' | 'executor', label: string, app: string | null, sheetVal: string | null) => { if (norm(app) !== norm(sheetVal)) w(key, label, app ?? ''); };
      text('project', 'Проект', c.project, row.project);
      text('goods', 'Товар', c.goods, row.goods);
      text('executor', 'Исполнитель', c.executor, row.executor);
      if (norm(c.number) !== norm(row.contractNoRaw)) w('contractNo', 'Номер договора', c.number ?? '');
      if (!sameMoney(c.amount.toString(), row.amount)) w('amount', 'Сумма договора', Number(c.amount.toString()));
      if (c.currency !== row.currency && !o.skip?.has(`${c.id}:currency`)) w('currency', 'Валюта', c.currency);
      if (!row.planNotes.length && norm(c.notes) !== norm(row.notes)) w('notes', 'Примечание', c.notes ?? '');
      if (src.writePaid && row.openingPaid !== null) {
        const t = paidTarget(c);
        if (!sameMoney(t.total.toFixed(2), row.openingPaid)) w('paid', 'Оплачено', Number(t.total.toFixed(2)), { paid: { newPaid: t.total.toFixed(2), oldOpening: c.openingPaid.toFixed(2), paymentIds: t.ids } });
      }
      // план по неделям (только для года источника; текстовые заметки в ячейках не стираем)
      const app = planBy.get(c.id) ?? new Map<string, string>();
      for (const wc of layout.weekColumns) {
        const key = `${wc.month}-${wc.week}`;
        const a = app.get(key);
        const s = row.plan.find((p) => p.month === wc.month && p.week === wc.week);
        if (a === undefined && !s) continue;
        if (sameMoney(a, s?.amount)) continue;
        if (a === undefined && s?.formula) continue;
        if (s?.formula) { skip(c, `План ${wc.month}/W${wc.week}`, 'в ячейке формула — не перезаписываю'); continue; }
        writes.push({ row: row.rowNumber, col: wc.col, value: a === undefined ? '' : Number(a), label: `План ${wc.month}/W${wc.week}`, contractId: c.id, contractNo: c.number });
      }
    }

    // новые договоры из приложения — в первую свободную строку после последнего договора.
    // Ячейки с формулами (например «Остаток» = 0, протянутый вниз по пустым строкам) строку не занимают и не перезаписываются.
    const sheetUsed = (r: number) => { for (let cc = 1; cc <= sheet.colCount; cc++) { const x = sheet.cell(r, cc); if (x.kind !== 'empty' && !x.formula) return true; } return false; };
    let nextRow = Math.max(layout.headerRow, ...res.rows.map((r) => r.rowNumber)) + 1;
    const appended: { c: (typeof contracts)[number]; row: number }[] = [];
    for (const c of append.slice(0, MAX_APPEND)) {
      while (sheetUsed(nextRow) || appended.some((a) => a.row === nextRow)) nextRow++;
      const row = nextRow++;
      const put = (key: keyof NonNullable<LayoutMapping['fields']>, label: string, value: string | number | null) => {
        const col = layout.fields[key];
        if (col !== undefined && value !== null && value !== '' && !sheet.cell(row, col).formula) writes.push({ row, col, value, label: `${label} (новая строка)`, contractId: c.id, contractNo: c.number });
      };
      put('supplier', 'Контрагент', c.supplier.taxId && !c.supplier.name.includes(c.supplier.taxId) ? `${c.supplier.name}\nИНН: ${c.supplier.taxId}` : c.supplier.name); put('contractNo', 'Номер договора', c.number); put('goods', 'Товар', c.goods); put('project', 'Проект', c.project);
      put('amount', 'Сумма договора', Number(c.amount.toString())); put('currency', 'Валюта', c.currency); put('executor', 'Исполнитель', c.executor); put('notes', 'Примечание', c.notes);
      const t = paidTarget(c);
      put('paid', 'Оплачено', Number((src.writePaid ? t.total : dec(c.openingPaid.toString())).toFixed(2)));
      for (const wc of layout.weekColumns) { const a = planBy.get(c.id)?.get(`${wc.month}-${wc.week}`); if (a !== undefined && !sheet.cell(row, wc.col).formula) writes.push({ row, col: wc.col, value: Number(a), label: `План ${wc.month}/W${wc.week} (новая строка)`, contractId: c.id, contractNo: c.number }); }
      appended.push({ c, row });
    }
    for (const c of append.slice(MAX_APPEND)) skip(c, 'Новая строка', `за один раз добавляется не больше ${MAX_APPEND} строк — остальные в следующий раз`);

    if (!writes.length) return;
    if (writes.length > MAX_WRITES && !o.force) {
      rep.blocked = { planned: writes.length, limit: MAX_WRITES };
      return;
    }

    const token = await this.client.accessToken(cred.refreshTokenEnc);
    const q = (name: string) => `'${name.replace(/'/g, "''")}'`;
    await this.client.writeValues(src.spreadsheetId, token, writes.map((x) => ({ range: `${q(src.sheetName)}!${addr(x.row, x.col)}`, values: [[x.value]] })));
    rep.written = writes.length; rep.rowsAppended = appended.length;

    // что записали — теперь и в приложении «учтено в таблице»
    for (const a of appended) await this.prisma.contract.update({ where: { id: a.c.id }, data: { sourceRow: a.row } });
    for (const x of writes) {
      if (!x.paid) continue;
      const ok = await this.prisma.contract.updateMany({ where: { id: x.contractId, openingPaid: x.paid.oldOpening }, data: { openingPaid: x.paid.newPaid, sourcePaid: x.paid.newPaid } });
      if (ok.count) { await this.prisma.payment.updateMany({ where: { id: { in: x.paid.paymentIds } }, data: { reflectedInOpening: true } }); rep.paidSynced++; }
    }
    await this.audit.log({
      userId: who.id, userEmail: who.email, action: 'sheet.write', entity: 'GoogleSource', entityId: src.id,
      meta: { cells: writes.length, rowsAppended: appended.length, paidSynced: rep.paidSynced, sample: writes.slice(0, 15).map((x) => `${x.contractNo ?? '—'}: ${x.label} → ${x.value === '' ? '(пусто)' : x.value}`) }, ip,
    });
    this.log.log(`Запись в таблицу ${src.id}: ячеек ${writes.length}, новых строк ${appended.length}, оплат ${rep.paidSynced}`);
  }
}
