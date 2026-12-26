import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type GoogleSource } from '@prisma/client';
import { dec } from '@pf/shared';
import type { ParsedRow } from '@pf/shared/import';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/types';
import { ImportsService } from '../imports/imports.service';
import { PrismaService } from '../prisma/prisma.service';

type CRow = Prisma.ContractGetPayload<{ include: { supplier: { select: { name: true } } } }> & { renamed?: boolean };
const importable = (s: string) => s === 'OK' || s === 'WARNING';
export const MONTH = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const norm = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
const sameMoney = (a: unknown, b: unknown) => { const x = norm(a), y = norm(b); if (!x && !y) return true; if (!x || !y) return false; return dec(x).eq(dec(y)); };
const joinNotes = (r: ParsedRow) => [r.notes, ...r.planNotes].filter(Boolean).join('\n') || null;

export interface LiveReport {
  fieldChanges: number; planChanges: number; paidChanges: number; rowsAdded: number; rowsRemoved: number; conflicts: number; events: number;
  /** Поля, которые нельзя записывать обратно в таблицу, пока конфликт не решён: «<договор>:<поле>» */
  skipPush: string[];
}

/**
 * «Таблица → приложение» без ожидания подтверждения. Для каждого договора применяется трёхстороннее слияние:
 *   значение в таблице сейчас  /  значение в таблице при прошлой синхронизации (база)  /  значение в приложении.
 * Таблица побеждает только там, где её РЕАЛЬНО изменили с прошлого раза; свои правки приложения, которые ещё не дошли до таблицы,
 * не затираются; и «эхо» собственных записей приложения не считается чужим изменением. Каждое изменение пишется в журнал
 * SheetChange (подсветка для тех, у кого есть право sheets.changes) и в аудит.
 */
/** Номер договора без разницы в пробелах и переносах строк (в ячейке номер мог быть перенесён на вторую строку) */
const ws = (v: string | null | undefined) => (v ?? '').replace(/\s+/g, ' ').trim();

@Injectable()
export class LiveSyncService {
  private log = new Logger('LiveSync');
  constructor(private prisma: PrismaService, private audit: AuditService, private imports: ImportsService) {}

  /**
   * База для трёхстороннего слияния: последняя сохранённая версия ЭТОГО источника. Если источник ещё ни разу не сохранялся,
   * а данные в приложение попали загрузкой файла того же листа (ручной импорт, без источника), — база этот файл:
   * без неё живая синхронизация навсегда останавливалась бы на «Есть изменения».
   */
  async findBase(src: Pick<GoogleSource, 'id' | 'sheetName'>, excludeId: string) {
    const own = await this.prisma.importBatch.findFirst({ where: { status: 'COMMITTED', sourceId: src.id, sheetName: src.sheetName, id: { not: excludeId } }, orderBy: { committedAt: 'desc' } });
    if (own) return own;
    const file = await this.prisma.importBatch.findFirst({ where: { status: 'COMMITTED', sourceId: null, sheetName: src.sheetName, id: { not: excludeId } }, orderBy: { committedAt: 'desc' } });
    if (!file) return null;
    // Совпадение названия листа ещё ничего не значит: файл годится в базу, только если это та же таблица —
    // почти все строки (по ключу договора) есть и там, и там. Иначе первый импорт остаётся за человеком.
    const keys = async (id: string) => new Set((await this.prisma.importRow.findMany({ where: { batchId: id } })).map((r) => r.data as unknown as ParsedRow).filter((r) => importable(r.status)).map((r) => r.identityKey));
    const [cur, prev] = await Promise.all([keys(excludeId), keys(file.id)]);
    if (!cur.size || !prev.size) return null;
    let common = 0; for (const k of cur) if (prev.has(k)) common++;
    // допускается разница до 20% строк (но не меньше 2 строк — для маленьких таблиц), и совпадать должна хотя бы половина
    const close = (n: number) => n - common <= Math.max(2, 0.2 * n) && common >= 0.5 * n;
    return close(cur.size) && close(prev.size) ? file : null;
  }

  async apply(src: GoogleSource, batchId: string, who: { id: string; email: string }, ip: string | null = null): Promise<LiveReport> {
    const batch = await this.prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } });
    const year = batch.planYear ?? src.planYear;
    const rows = (await this.prisma.importRow.findMany({ where: { batchId } })).map((r) => r.data as unknown as ParsedRow);
    const good = rows.filter((r) => importable(r.status));
    const base = await this.findBase(src, batchId);
    const prevAll = base ? (await this.prisma.importRow.findMany({ where: { batchId: base.id } })).map((r) => r.data as unknown as ParsedRow).filter((r) => importable(r.status)) : [];
    const prevByKey = new Map(prevAll.map((r) => [r.identityKey, r]));
    const rep: LiveReport = { fieldChanges: 0, planChanges: 0, paidChanges: 0, rowsAdded: 0, rowsRemoved: 0, conflicts: 0, events: 0, skipPush: [] };

    // ---- соответствие строк договорам: по ключу, затем «переименование» (та же строка и поставщик) и «усыновление» договора, созданного в приложении ----
    const byKey = new Map((await this.prisma.contract.findMany({ where: { identityKey: { in: good.map((r) => r.identityKey) } }, include: { supplier: { select: { name: true } } } })).map((c) => [c.identityKey, c]));
    const matched = new Map<ParsedRow, CRow>();
    const unmatched: ParsedRow[] = [];
    for (const r of good) { const c = byKey.get(r.identityKey); if (c) matched.set(r, c); else unmatched.push(r); }

    if (unmatched.length) {
      const aliases = await this.prisma.supplierAlias.findMany({ where: { exactKey: { in: unmatched.map((r) => r.supplierExactKey!).filter(Boolean) } } });
      const supByKey = new Map(aliases.map((a) => [a.exactKey, a.supplierId]));
      const usedIds = new Set([...matched.values()].map((c) => c.id));
      const candidates = await this.prisma.contract.findMany({ where: { status: 'ACTIVE', id: { notIn: [...usedIds] }, supplierId: { in: [...new Set(supByKey.values())] } }, include: { supplier: { select: { name: true } } } });
      // «Та же строка» имеет смысл только внутри одной таблицы: договор из другой подключённой таблицы с тем же номером строки не трогаем
      const batchIds = [...new Set(candidates.map((c) => c.sourceBatchId).filter(Boolean) as string[])];
      const batchSrc = new Map((await this.prisma.importBatch.findMany({ where: { id: { in: batchIds } }, select: { id: true, sourceId: true } })).map((b) => [b.id, b.sourceId]));
      const single = (await this.prisma.googleSource.count()) <= 1;
      const sameTable = (bid: string) => { if (single) return true; const sid = batchSrc.get(bid); return sid === src.id || (sid === null && bid === base?.id); };
      for (const r of [...unmatched]) {
        const sup = supByKey.get(r.supplierExactKey!);
        if (!sup) continue;
        const hit = candidates.find((c) => !usedIds.has(c.id) && c.supplierId === sup && (
          (c.sourceBatchId !== null && c.sourceRow === r.rowNumber && sameTable(c.sourceBatchId)) ||                                                         // строку переименовали (номер/товар): прежний ключ договора среди строк таблицы уже не найден
          // договор создан в приложении и записан в таблицу: та же строка и номер (сумму потом могли поменять) или номер, сумма и валюта
          (c.sourceBatchId === null && ws(c.number) === ws(r.contractNoRaw) && ((c.sourceRow !== null && c.sourceRow === r.rowNumber) || (sameMoney(c.amount.toString(), r.amount) && c.currency === r.currency)))
        ));
        if (!hit) continue;
        usedIds.add(hit.id);
        matched.set(r, { ...hit, renamed: true });
        unmatched.splice(unmatched.indexOf(r), 1);
      }
    }

    // ---- слияние по каждому сопоставленному договору ----
    await this.prisma.$transaction(async (tx) => {
      for (const [r, c] of matched) {
        const p = prevByKey.get(r.identityKey) ?? [...prevByKey.values()].find((x) => c.sourceRow !== null && x.rowNumber === c.sourceRow && x.supplierExactKey === r.supplierExactKey);
        const data: Prisma.ContractUpdateInput = {};
        const events: { kind: string; field: string; from: string | null; to: string | null; note?: string | null }[] = [];
        const before: Record<string, unknown> = {}, after: Record<string, unknown> = {};

        const merge = (key: 'project' | 'goods' | 'number' | 'executor' | 'notes', label: string, now: string | null, was: string | null | undefined, app: string | null) => {
          if (was === undefined) return;                                   // нет базы — не знаем, кто менял: приложение не трогаем
          if (norm(now) === norm(was)) return;                              // в таблице не менялось
          if (norm(now) === norm(app)) return;                              // эхо записи самого приложения
          (data as any)[key] = now === null || now === '' ? null : now;
          before[key] = app; after[key] = now;
          events.push({ kind: 'FIELD', field: label, from: app, to: now, note: norm(app) !== norm(was) ? 'в приложении это значение тоже менялось — принято значение таблицы' : null });
        };
        merge('project', 'Проект', r.project, p?.project, c.project);
        merge('goods', 'Товар', r.goods, p?.goods, c.goods);
        merge('number', 'Номер договора', r.contractNoRaw, p?.contractNoRaw, c.number);
        merge('executor', 'Исполнитель', r.executor, p?.executor, c.executor);
        merge('notes', 'Примечание', joinNotes(r), p ? joinNotes(p) : undefined, c.notes);
        if (c.renamed || (c.identityKey !== r.identityKey)) { data.identityKey = r.identityKey; (data as any).sourceBatchId = batchId; data.sourceRow = r.rowNumber; }
        else if (c.sourceRow !== r.rowNumber) data.sourceRow = r.rowNumber;   // строки сдвинулись (вставили строку выше)

        // сумма и валюта
        if (p && !sameMoney(r.amount, p.amount) && !sameMoney(r.amount, c.amount.toString())) {
          data.amount = r.amount!; before.amount = c.amount.toFixed(2); after.amount = r.amount;
          events.push({ kind: 'FIELD', field: 'Сумма договора', from: c.amount.toFixed(2), to: r.amount, note: !sameMoney(c.amount.toString(), p.amount) ? 'в приложении сумма тоже менялась — принято значение таблицы' : null });
        }
        if (p && r.currency && p.currency !== r.currency && c.currency !== r.currency) {
          const withPayments = await tx.payment.count({ where: { contractId: c.id, status: { in: ['PENDING', 'APPROVED'] } } });
          if (withPayments) {
            rep.conflicts++; rep.skipPush.push(`${c.id}:currency`);
            const dup = await tx.reconciliationTask.findFirst({ where: { contractId: c.id, status: { in: ['PENDING', 'MATCHED'] }, type: 'SOURCE_CHANGED' } });
            const details = { changes: [{ field: 'currency', from: c.currency, to: r.currency }], fingerprint: r.fingerprint, row: r.rowNumber };
            if (dup) await tx.reconciliationTask.update({ where: { id: dup.id }, data: { batchId, details } });
            else await tx.reconciliationTask.create({ data: { type: 'SOURCE_CHANGED', contractId: c.id, batchId, details } });
            events.push({ kind: 'FIELD', field: 'Валюта', from: c.currency, to: r.currency, note: 'НЕ применено: по договору есть платежи — решите в «Сверке»' });
          } else {
            data.currency = r.currency; before.currency = c.currency; after.currency = r.currency;
            events.push({ kind: 'FIELD', field: 'Валюта', from: c.currency, to: r.currency });
          }
        }

        // оплата («Оплачено»): прирост сопоставляется с подтверждёнными платежами приложения, чтобы не учесть их дважды
        const paidWas = p?.openingPaid ?? c.sourcePaid?.toString() ?? null;
        if (r.openingPaid !== null && paidWas !== null && !sameMoney(r.openingPaid, paidWas)) {
          if (sameMoney(r.openingPaid, c.openingPaid.toString())) data.sourcePaid = r.openingPaid;      // эхо нашей записи в таблицу
          else {
            const delta = dec(r.openingPaid).minus(c.openingPaid.toString());
            const pool = await tx.payment.findMany({ where: { contractId: c.id, status: 'APPROVED', kind: 'PAYMENT', reflectedInOpening: false } });
            let picked: typeof pool = [];
            let note: string;
            if (delta.gt(0)) {
              picked = subsetSum(pool, delta);
              const left = pool.filter((x) => !picked.includes(x));
              note = picked.length ? `сопоставлено с платежами приложения: ${picked.length}`
                : left.length ? 'ВНИМАНИЕ: в приложении есть подтверждённые платежи, не сопоставленные с этим приростом — проверьте, нет ли двойного учёта' : 'прирост оплаты, которого нет среди платежей приложения (исторический платёж)';
            } else note = 'оплата в таблице УМЕНЬШЕНА';
            for (const x of picked) await tx.payment.update({ where: { id: x.id }, data: { reflectedInOpening: true } });
            data.openingPaid = r.openingPaid; data.sourcePaid = r.openingPaid; before.openingPaid = c.openingPaid.toFixed(2); after.openingPaid = r.openingPaid;
            events.push({ kind: 'PAID', field: 'Оплачено', from: c.openingPaid.toFixed(2), to: r.openingPaid, note });
            rep.paidChanges++;
          }
        } else if (c.sourcePaid === null && r.openingPaid !== null) data.sourcePaid = r.openingPaid;

        if (Object.keys(data).length) await tx.contract.update({ where: { id: c.id }, data });

        // план: таблица побеждает в тех ячейках, которые в ней изменили с прошлого раза
        const pk = (x: { month: number; week: number }) => `${x.month}-${x.week}`;
        const nowPlan = new Map(r.plan.map((x) => [pk(x), x.amount]));
        const wasPlan = new Map((p?.plan ?? []).map((x) => [pk(x), x.amount]));
        if (p) {
          const appPlan = new Map((await tx.planEntry.findMany({ where: { contractId: c.id, year } })).map((e) => [`${e.month}-${e.week}`, e]));
          for (const key of new Set([...nowPlan.keys(), ...wasPlan.keys()])) {
            const now = nowPlan.get(key), was = wasPlan.get(key), app = appPlan.get(key);
            if (sameMoney(now, was)) continue;
            if (sameMoney(now, app?.amount.toString())) continue;
            const [m, w] = key.split('-').map(Number) as [number, 1 | 2 | 3 | 4];
            if (now === undefined) { if (app) await tx.planEntry.delete({ where: { id: app.id } }); }
            else if (app) await tx.planEntry.update({ where: { id: app.id }, data: { amount: now, source: 'IMPORT' } });
            else await tx.planEntry.create({ data: { contractId: c.id, year, month: m, week: w, amount: now, currency: c.currency, source: 'IMPORT' } });
            events.push({ kind: 'PLAN', field: `План ${MONTH[m - 1]} W${w}`, from: app ? app.amount.toFixed(2) : null, to: now ?? null });
            rep.planChanges++;
          }
        }

        if (events.length) {
          for (const e of events) {
            await tx.sheetChange.create({ data: { sourceId: src.id, contractId: c.id, rowNumber: r.rowNumber, supplierName: c.supplier.name, contractNo: r.contractNoRaw ?? c.number, kind: e.kind, field: e.field, fromValue: e.from, toValue: e.to, note: e.note ?? null } });
          }
          rep.events += events.length; rep.fieldChanges += events.filter((e) => e.kind === 'FIELD').length;
          await this.audit.log({ userId: who.id, userEmail: who.email, action: 'sheet.apply', entity: 'Contract', entityId: c.id, before, after, meta: { sourceId: src.id, batchId, row: r.rowNumber, changes: events.map((e) => `${e.field}: ${e.from ?? '—'} → ${e.to ?? '—'}`) }, ip }, tx);
        }
      }
    }, { timeout: 120_000, maxWait: 10_000 });

    // ---- новые строки: создаём договоры (поставщики, план) тем же кодом, что и при импорте ----
    if (unmatched.length) {
      const report = await this.imports.commitRows(batchId, unmatched, batch.extras, year, who as AuthUser);
      rep.rowsAdded = report.contractsCreated;
      if (base) {
        const created = await this.prisma.contract.findMany({ where: { identityKey: { in: unmatched.map((r) => r.identityKey) } }, include: { supplier: { select: { name: true } } } });
        for (const c of created) {
          await this.prisma.sheetChange.create({ data: { sourceId: src.id, contractId: c.id, rowNumber: c.sourceRow, supplierName: c.supplier.name, contractNo: c.number, kind: 'ROW_ADDED', field: 'Новая строка', toValue: `${c.amount.toFixed(2)} ${c.currency}` } });
          rep.events++;
        }
      }
    }

    // ---- удалённые из таблицы строки: договор НЕ удаляется и не архивируется, но изменение фиксируется ----
    if (base) {
      const nowKeys = new Set(good.map((r) => r.identityKey));
      const renamedFrom = new Set([...matched.values()].filter((c) => c.renamed).map((c) => c.id));
      for (const p of prevAll) {
        if (nowKeys.has(p.identityKey)) continue;
        const c = await this.prisma.contract.findFirst({ where: { identityKey: p.identityKey }, include: { supplier: { select: { name: true } } } });
        if (!c || renamedFrom.has(c.id)) continue;
        await this.prisma.sheetChange.create({ data: { sourceId: src.id, contractId: c.id, rowNumber: p.rowNumber, supplierName: c.supplier.name, contractNo: c.number, kind: 'ROW_REMOVED', field: 'Строка удалена в таблице', note: 'договор в приложении сохранён — архивируйте его сами, если он больше не нужен' } });
        rep.rowsRemoved++; rep.events++;
      }
    }

    await this.prisma.importBatch.update({ where: { id: batchId }, data: { status: 'COMMITTED', committedAt: new Date(), planYear: year, report: { live: true, ...rep } as unknown as Prisma.InputJsonValue } });
    this.log.log(`Живая синхронизация ${src.id}: событий ${rep.events} (поля ${rep.fieldChanges}, план ${rep.planChanges}, оплата ${rep.paidChanges}, новых ${rep.rowsAdded}, удалённых ${rep.rowsRemoved})`);
    return rep;
  }
}

/** Подмножество платежей (до 3 штук), точно дающее сумму delta; пусто — если такого нет. */
function subsetSum<T extends { amount: { toString(): string } }>(pool: T[], delta: ReturnType<typeof dec>): T[] {
  const items = pool.slice(0, 14);
  for (const size of [1, 2, 3]) {
    const walk = (start: number, left: number, acc: T[]): T[] | null => {
      if (left === 0) return acc.reduce((a, x) => a.plus(x.amount.toString()), dec(0)).eq(delta) ? acc : null;
      for (let i = start; i < items.length; i++) { const r = walk(i + 1, left - 1, [...acc, items[i]!]); if (r) return r; }
      return null;
    };
    const hit = walk(0, size, []);
    if (hit) return hit;
  }
  return [];
}
