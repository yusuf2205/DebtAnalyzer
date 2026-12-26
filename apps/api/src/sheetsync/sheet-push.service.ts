import { Injectable, Logger } from '@nestjs/common';
import type { GoogleSource } from '@prisma/client';
import { dec } from '@pf/shared';
import { analyzeSheet, serviceStartRow, type LayoutMapping, type ParsedRow, type SheetData } from '@pf/shared/import';
import { AuditService } from '../audit/audit.service';
import { GoogleClient } from '../google/google-client.service';
import { PrismaService } from '../prisma/prisma.service';
import { splitSupplierInn } from '../memos/memo-format';
import { contractDebt, netPaidMap } from '../common/metrics';

const MAX_WRITES = 200;        // больше за один раз без явного подтверждения администратора не пишем (защита при первом включении)
const MAX_APPEND = 50;
const MAX_PAINT = 500;
/** Заливка строки договора по оплате: светло-зелёная — оплачен полностью, светло-жёлтая — частично (как «светло-зелёный 3» и «светло-жёлтый 3» в Google Таблицах) */
const PAINT = { PAID: { red: 0.851, green: 0.918, blue: 0.827 }, PARTIAL: { red: 1, green: 0.949, blue: 0.8 } } as const;
type Paint = keyof typeof PAINT;
const norm = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
const sameMoney = (a: unknown, b: unknown) => { const x = norm(a), y = norm(b); if (!x && !y) return true; if (!x || !y) return dec(x || '0').eq(dec(y || '0')); return dec(x).eq(dec(y)); };
const joinNotes = (r: ParsedRow) => [r.notes, ...r.planNotes].filter(Boolean).join('\n') || null;
const colName = (n: number) => { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };

export interface PushReport {
  at: string; written: number; rowsAppended: number; paidSynced: number; painted?: number;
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
    // Состояние оплаты договора (с учётом всех подтверждённых платежей приложения) — для заливки строки
    const net = await netPaidMap(this.prisma, contracts.map((c) => c.id));
    const paintOf = (c: (typeof contracts)[number]): Paint | null => {
      const st = contractDebt({ amount: c.amount, openingPaid: c.openingPaid, currency: c.currency, newPaid: net.get(c.id) }).state;
      return st === 'PAID' || st === 'OVERPAID' ? 'PAID' : st === 'PARTIAL' ? 'PARTIAL' : null;
    };
    const rowOf = new Map<string, number>();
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
    const service = serviceStartRow(sheet, layout.headerRow);
    const append: (typeof contracts) = [];
    const skip = (c: (typeof contracts)[number], field: string, reason: string) => rep.skipped.push({ contract: c.number, field, reason });

    for (const c of contracts) {
      let row: ParsedRow | undefined = rowsByKey.get(c.identityKey);
      if (!row && c.sourceBatchId === null) {   // договор создан в приложении: ищем его строку (уже записанную, но ещё не «усыновлённую»)
        const keys = new Set(c.supplier.aliases.map((a) => a.exactKey));
        // по строке, куда договор был записан (сумму потом могли поменять), или по номеру, сумме и валюте
        row = res.rows.find((r) => !used.has(r) && r.supplierExactKey && keys.has(r.supplierExactKey) && c.sourceRow !== null && r.rowNumber === c.sourceRow && norm(r.contractNoRaw).replace(/\s+/g, ' ') === norm(c.number).replace(/\s+/g, ' '))
          ?? res.rows.find((r) => !used.has(r) && r.supplierExactKey && keys.has(r.supplierExactKey) && norm(r.contractNoRaw).replace(/\s+/g, ' ') === norm(c.number).replace(/\s+/g, ' ') && sameMoney(r.amount, c.amount.toString()) && r.currency === c.currency);
      }
      if (!row) {
        // только созданные ПОСЛЕ включения записи и только в основную таблицу; уже записанный договор второй раз не добавляется
        // (кроме ошибочно записанного под блоком «Курс валют / Итоговые суммы» — он переносится на место, см. ниже)
        const misplaced = c.sourceRow !== null && !!service && c.sourceRow >= service;
        const written = c.sourceRow !== null && !misplaced;
        // записанный не туда (под итоги) переносится на место, даже если запись потом выключали и включали снова
        if (mayAppend && c.sourceBatchId === null && ((src.writeBackAt && c.createdAt >= src.writeBackAt) || misplaced)) {
          if (written) skip(c, 'Новая строка', `уже записан в строку ${c.sourceRow}, но при чтении таблицы строка не найдена — проверьте её вручную`);
          else append.push(c);
        }
        continue;
      }
      used.add(row);
      rowOf.set(c.id, row.rowNumber);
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
      if (!row.planNotes.length && norm(c.notes) !== norm(row.notes)) {
        // в ячейке шаблонный текст («Дата готовности производства:») — дописываем под ним, а не стираем
        const raw = layout.fields.notes ? sheet.cell(row.rowNumber, layout.fields.notes) : null;
        const tmpl = row.notes === null && raw && raw.kind === 'string' && !raw.formula ? norm(raw.value) : '';
        w('notes', 'Примечание', tmpl && c.notes ? `${tmpl}\n${c.notes}` : c.notes ?? '');
      }
      // пустая ячейка «Оплачено» тоже заполняется (первая оплата по договору), если в таблице есть эта колонка
      if (src.writePaid && layout.fields.paid !== undefined) {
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

    // Самоочистка: строки договоров приложения, по ошибке записанные под блоком «Курс валют / Итоговые суммы»
    // (там их чтение не видит, и раньше они дописывались каждый раз заново) — стираются; договор записывается на своё место выше.
    const F = layout.fields;
    const val = (r: number, col: number | undefined) => { if (!col) return ''; const x = sheet.cell(r, col); return x.kind === 'empty' || x.kind === 'error' ? '' : norm(x.value); };
    let cleared = 0;
    if (service && F.contractNo && F.amount) {
      const mine = contracts.filter((c) => c.sourceBatchId === null && c.number);
      for (let r = service; r <= sheet.rowCount; r++) {
        const c = mine.find((m) => val(r, F.contractNo) === norm(m.number) && sameMoney(val(r, F.amount), m.amount.toString()) && (!F.currency || val(r, F.currency) === m.currency));
        if (!c) continue;
        for (let cc = 1; cc <= sheet.colCount; cc++) { const x = sheet.cell(r, cc); if (x.kind !== 'empty' && !x.formula) writes.push({ row: r, col: cc, value: '', label: 'Стёрта ошибочная копия под итогами', contractId: c.id, contractNo: c.number }); }
        cleared++;
      }
    }

    // новые договоры из приложения — в первую свободную строку после последнего договора и ВЫШЕ служебного блока.
    // Строку занимают только данные договора (проект, номер, контрагент, товар, сумма, оплачено, валюта): шаблонный текст
    // в «Примечании» («Дата готовности производства:») и протянутые формулы — не занимают и не перезаписываются.
    const dataCols = [F.project, F.contractNo, F.supplier, F.goods, F.amount, F.paid, F.currency].filter((x): x is number => x !== undefined);
    const sheetUsed = (r: number) => dataCols.some((cc) => { const x = sheet.cell(r, cc); return x.kind !== 'empty' && !x.formula; }) && !writes.some((w) => w.row === r && w.value === '');
    const lastData = Math.max(layout.headerRow, ...res.rows.map((r) => r.rowNumber));
    let nextRow = lastData + 1;
    const appended: { c: (typeof contracts)[number]; row: number }[] = [];
    // Формулы соседней строки (например «Остаток» = Сумма − Оплачено) — протягиваются в новую строку
    const shift = (f: string, from: number, to: number) => f.replace(/(\$?[A-Z]{1,3})(\$?)(\d+)(?![\d(])/g, (m, c1: string, abs: string, n: string) => (abs === '' && Number(n) === from ? `${c1}${to}` : m));
    for (const c of append.slice(0, MAX_APPEND)) {
      while (sheetUsed(nextRow) || appended.some((a) => a.row === nextRow)) nextRow++;
      if (service && nextRow >= service) { skip(c, 'Новая строка', 'нет свободной строки до блока «Курс валют / Итоговые суммы» — добавьте пустые строки над ним'); continue; }
      const row = nextRow++;
      const put = (key: keyof NonNullable<LayoutMapping['fields']>, label: string, value: string | number | null) => {
        const col = layout.fields[key];
        if (col !== undefined && value !== null && value !== '' && !sheet.cell(row, col).formula) writes.push({ row, col, value, label: `${label} (новая строка)`, contractId: c.id, contractNo: c.number });
      };
      // Контрагент — как в соседних строках: название, ниже «ИНН …» (ИНН из названия переносится на свою строку)
      const sup = splitSupplierInn(c.supplier.name, c.supplier.taxId);
      put('supplier', 'Контрагент', sup.inn ? `${sup.name}\nИНН ${sup.inn}` : sup.name); put('contractNo', 'Номер договора', c.number); put('goods', 'Товар', c.goods); put('project', 'Проект', c.project);
      put('amount', 'Сумма договора', Number(c.amount.toString())); put('currency', 'Валюта', c.currency); put('executor', 'Исполнитель', c.executor); put('notes', 'Примечание', c.notes);
      const t = paidTarget(c);
      const paid = src.writePaid ? t.total : dec(c.openingPaid.toString());
      if (!paid.isZero()) put('paid', 'Оплачено', Number(paid.toFixed(2)));
      for (const wc of layout.weekColumns) { const a = planBy.get(c.id)?.get(`${wc.month}-${wc.week}`); if (a !== undefined && !sheet.cell(row, wc.col).formula) writes.push({ row, col: wc.col, value: Number(a), label: `План ${wc.month}/W${wc.week} (новая строка)`, contractId: c.id, contractNo: c.number }); }
      if (lastData > layout.headerRow) {
        for (let cc = 1; cc <= sheet.colCount; cc++) {
          const f = sheet.cell(lastData, cc).formula, here = sheet.cell(row, cc);
          if (f && !here.formula && here.kind === 'empty' && !writes.some((w) => w.row === row && w.col === cc)) writes.push({ row, col: cc, value: shift(f, lastData, row), label: 'Формула (новая строка)', contractId: c.id, contractNo: c.number });
        }
      }
      appended.push({ c, row });
      rowOf.set(c.id, row);
    }
    for (const c of append.slice(MAX_APPEND)) skip(c, 'Новая строка', `за один раз добавляется не больше ${MAX_APPEND} строк — остальные в следующий раз`);

    // Заливка строк по оплате: сверяется с фактическим цветом в таблице (строку могли переставить, вставить значения, сбросить
    // оформление) — перекрашивается только то, что не совпадает; чужую (ручную) заливку неоплаченных строк не трогаем
    const paints = contracts.flatMap((c) => { const row = rowOf.get(c.id); return row ? [{ id: c.id, row, want: paintOf(c) }] : []; });
    const colorCol = F.contractNo ?? F.supplier ?? 1;
    const prev = (src.paidColors ?? {}) as Record<string, Paint>;

    if (!writes.length) { await this.paint(src, cred.refreshTokenEnc, sheet.colCount, colorCol, paints, prev, rep); return; }
    // Стирание своих ошибочных копий под итогами в лимит не входит (оно строго по номеру, сумме и валюте договора)
    const planned = writes.filter((w) => w.label !== 'Стёрта ошибочная копия под итогами').length;
    if (planned > MAX_WRITES && !o.force) {
      rep.blocked = { planned, limit: MAX_WRITES };
      await this.paint(src, cred.refreshTokenEnc, sheet.colCount, colorCol, paints, prev, rep);
      return;
    }

    const token = await this.client.accessToken(cred.refreshTokenEnc);
    const q = (name: string) => `'${name.replace(/'/g, "''")}'`;
    await this.client.writeValues(src.spreadsheetId, token, writes.map((x) => ({ range: `${q(src.sheetName)}!${addr(x.row, x.col)}`, values: [[x.value]] })));
    rep.written = writes.length; rep.rowsAppended = appended.length;
    if (cleared) this.log.warn(`Стёрто ошибочных копий под итогами: ${cleared}`);

    // что записали — теперь и в приложении «учтено в таблице»
    for (const a of appended) await this.prisma.contract.update({ where: { id: a.c.id }, data: { sourceRow: a.row } });
    for (const x of writes) {
      if (!x.paid) continue;
      const ok = await this.prisma.contract.updateMany({ where: { id: x.contractId, openingPaid: x.paid.oldOpening }, data: { openingPaid: x.paid.newPaid, sourcePaid: x.paid.newPaid } });
      if (ok.count) { await this.prisma.payment.updateMany({ where: { id: { in: x.paid.paymentIds } }, data: { reflectedInOpening: true } }); rep.paidSynced++; }
    }
    await this.audit.log({
      userId: who.id, userEmail: who.email, action: 'sheet.write', entity: 'GoogleSource', entityId: src.id,
      meta: { cells: writes.length, rowsAppended: appended.length, strayRowsCleared: cleared, paidSynced: rep.paidSynced, sample: writes.slice(0, 15).map((x) => `${x.contractNo ?? '—'}: ${x.label} → ${x.value === '' ? '(пусто)' : x.value}`) }, ip,
    });
    this.log.log(`Запись в таблицу ${src.id}: ячеек ${writes.length}, новых строк ${appended.length}, оплат ${rep.paidSynced}`);
    await this.paint(src, cred.refreshTokenEnc, sheet.colCount, colorCol, paints, prev, rep);
  }

  /** Закрашивает строки договоров по оплате там, где фактический цвет не совпадает, и запоминает, что закрашено. */
  private async paint(src: GoogleSource, refreshTokenEnc: string, cols: number, colorCol: number, targets: { id: string; row: number; want: Paint | null }[], prev: Record<string, Paint>, rep: PushReport) {
    if (!targets.length) return;
    const token = await this.client.accessToken(refreshTokenEnc);
    const near = (a: { red: number; green: number; blue: number } | null, b: { red: number; green: number; blue: number }) => !!a && Math.abs(a.red - b.red) < 0.02 && Math.abs(a.green - b.green) < 0.02 && Math.abs(a.blue - b.blue) < 0.02;
    const ours = (a: { red: number; green: number; blue: number } | null) => near(a, PAINT.PAID) || near(a, PAINT.PARTIAL);
    let actual: Map<number, { red: number; green: number; blue: number } | null> | null = null;
    try {
      const rows = targets.map((t) => t.row);
      actual = await this.client.columnColors(src.spreadsheetId, token, src.sheetName, colName(colorCol), Math.min(...rows), Math.max(...rows));
    } catch (e) { this.log.warn(`Цвета строк не прочитаны (${(e as Error).message}) — сверка по сохранённому`); }
    const need = targets.filter((t) => {
      if (!actual) return t.want !== (prev[t.id] ?? null);
      const a = actual.get(t.row) ?? null;
      return t.want ? !near(a, PAINT[t.want]) : ours(a);   // неоплаченный: убираем только нашу заливку
    }).slice(0, MAX_PAINT);
    const next: Record<string, Paint> = {};
    for (const t of targets) if (t.want) next[t.id] = t.want;
    const same = JSON.stringify(next) === JSON.stringify(prev);
    if (!need.length) { if (!same) await this.prisma.googleSource.update({ where: { id: src.id }, data: { paidColors: next } }); return; }
    let gid = src.sheetGid;
    if (!gid) {
      gid = await this.client.sheetGid(src, token).catch(() => null);
      if (gid) await this.prisma.googleSource.update({ where: { id: src.id }, data: { sheetGid: gid } }).catch(() => undefined);
    }
    if (!gid) { rep.skipped.push({ contract: null, field: 'Цвет строк', reason: `не удалось узнать лист «${src.sheetName}» — строки не закрашены` }); return; }
    await this.client.paintRows(src.spreadsheetId, token, Number(gid), need.map((p) => ({ row: p.row, cols, color: p.want ? PAINT[p.want] : null })));
    await this.prisma.googleSource.update({ where: { id: src.id }, data: { paidColors: next } });
    rep.painted = need.length;
    this.log.log(`Таблица ${src.id}: закрашено строк по оплате ${need.length}`);
  }
}
