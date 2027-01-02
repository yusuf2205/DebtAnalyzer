import { BadRequestException, ForbiddenException, Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { contractScope, seesAllContracts, type ScopeUser } from '../common/contract-scope';
import { Prisma } from '@prisma/client';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { z } from 'zod';
import { dec, fuzzyFilter, money, supplierExactKey, supplierMatchKey } from '@pf/shared';
import { contractSearchText } from '../common/fuzzy-search';
/** Дата записки — по времени компании (Ташкент, UTC+5): после полуночи по Ташкенту уже новый день, хотя по UTC ещё вчера. */
const memoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.APP_TZ || 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
import { AuditService } from '../audit/audit.service';
import { contractDebt, netPaidMap } from '../common/metrics';
import { requestCoverage } from '../common/request-coverage';
import { loadConfig } from '../config';
import { PricesService } from '../prices/prices.service';
import { PrismaService } from '../prisma/prisma.service';
import { storeBuffer } from '../common/documents';
import { extractContract, type Extracted, type ExtractResult, type FileKind } from './contract-extract';
import { amountInWords, checkMemoName, checkPhone, contractNoKeys, DEFAULT_TEMPLATE, parseMemoStart, shownContractNo, type MemoProfile, fmtAmount, fmtDateRu, memoNote, normContractNo, parseCustom, STAGES, suggest, type MemoTemplate, type PaymentTerm, type Stage, type Suggestion, numberHasDate, splitSupplierInn, specOf, memoContractCell } from './memo-format';
import { renderMemoPdf, renderMemosArchivePdf, type MemoPrint, type MemoRow } from './memo-pdf';
import { GoogleClient } from '../google/google-client.service';
import { DriveDocsService } from '../system/drive-docs.service';

/** Сколько договоров (строк) может быть в одной служебной записке: столько помещается на лист A4. */
export const MEMO_MAX_LINES = 8;

export const TemplateSchema = z.object({
  prefix: z.string().trim().max(20),
  startNumber: z.coerce.number().int().min(1).max(10_000_000),
  addressee: z.array(z.string().trim().max(200)).min(1).max(6),
  intro: z.string().trim().min(1).max(1000),
  signers: z.array(z.object({ title: z.string().trim().min(1).max(120), name: z.string().trim().min(1).max(120) })).max(6),
  copiesPerPage: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  ownInn: z.string().trim().regex(/^(\d{9})?$/, 'ИНН — 9 цифр').default(''),
}).strict();

const AMOUNT_TITLE: Record<string, string> = { UZS: 'Сумма оплаты в сумах', USD: 'Сумма оплаты в долларах США', EUR: 'Сумма оплаты в евро', RUB: 'Сумма оплаты в рублях' };
const CUR_SHORT: Record<string, string> = { UZS: 'сум', USD: 'USD', EUR: 'EUR', RUB: 'руб.' };
const contractInclude = { supplier: { select: { id: true, name: true, taxId: true } } } satisfies Prisma.ContractInclude;
type ContractFull = Prisma.ContractGetPayload<{ include: typeof contractInclude }>;
/** Что известно о файле для поиска в реестре. */
export type FileQuery = { number?: string | null; inn?: string | null; inns?: string[]; supplierName?: string | null; specNo?: string | null; specDate?: string | null; date?: string | null };
type Hit = ContractFull & { sure: boolean };
export type MemoChoice = { option: 'term' | 'rest' } | { custom: string };
export type StoredFile = { filename: string; mime: string; size: number; sha256: string; path: string };
/** Какие файлы читаются как договор (текст PDF, Word, фото/скан через ИИ). */
export const CONTRACT_FILE_KINDS: Record<string, FileKind> = { pdf: 'pdf', docx: 'docx', jpg: 'image', jpeg: 'image', png: 'image' };
/** Прочитанный, но ещё не прикреплённый файл (договор не найден однозначно): ждёт выбора пользователя. */
interface PendingFile { file: StoredFile; extracted: Extracted; userId: string; at: number }
const PENDING_TTL_MS = 60 * 60 * 1000;

export interface ContractState {
  contract: ContractFull;
  suggestion: Suggestion;
  /** Сумма открытых заявок (на согласовании/согласованных) — уже запрошено, но ещё не оплачено */
  pending: string;
}

/**
 * Служебные записки на оплату: расчёт суммы (график договора / остаток), нумерация, заявка на оплату и печатная форма.
 * Сумма записки никогда не превышает остаток долга за вычетом уже открытых заявок по договору.
 */
@Injectable()
export class MemosService {
  constructor(private prisma: PrismaService, private audit: AuditService, private google: GoogleClient, private driveDocs: DriveDocsService, private prices: PricesService) {}

  /** Сохраняет файл договора и читает из него номер, поставщика, сумму и график оплаты. */
  async readContractFile(buf: Buffer, name: string): Promise<ExtractResult & { file: StoredFile }> {
    const kind = CONTRACT_FILE_KINDS[name.split('.').pop()?.toLowerCase() ?? ''];
    if (!kind) throw new BadRequestException('Нужен файл договора: PDF, Word (.docx) или фото (JPG, PNG)');
    const cfg = loadConfig();
    const file = await storeBuffer(buf, name, cfg.UPLOAD_DIR);
    const ownInn = cfg.OWN_INN || (await this.template()).ownInn || null;
    return { file, ...(await extractContract(cfg, buf, kind, file.mime, ownInn, name)) };
  }

  /**
   * Прикрепляет файл к «Документам» договора (тот же файл повторно не добавляется) и переносит из него в договор то,
   * чего там ещё нет: график оплаты и «что поставляется».
   */
  async attachDocument(contractId: string, file: StoredFile, ex: Extracted | null, userId: string, userEmail: string, via: 'web' | 'doc-bot', ip: string | null = null) {
    let doc = await this.prisma.contractDocument.findFirst({ where: { contractId, sha256: file.sha256, deletedAt: null } });
    if (doc) await unlink(file.path).catch(() => undefined);
    else {
      doc = await this.prisma.contractDocument.create({ data: { contractId, ...file, uploadedById: userId } });
      await this.audit.log({ userId, userEmail, action: 'contract.document_add', entity: 'Contract', entityId: contractId, after: { documentId: doc.id, filename: doc.filename, size: doc.size, sha256: doc.sha256 }, meta: { via }, ip });
      this.driveDocs.push(doc.id);   // копия в Google Drive — в фоне (не подключён Google — пропускается)
    }
    if (ex?.paymentTerms?.length) await this.rememberTerms(contractId, ex.paymentTerms);
    if (ex?.items?.length) await this.prices.rememberItems(contractId, ex.items);
    if (ex?.goods?.trim()) await this.prisma.contract.updateMany({ where: { id: contractId, OR: [{ goods: null }, { goods: '' }] }, data: { goods: ex.goods.trim().slice(0, 500) } });
    if (ex?.supplierInn) {
      const c = await this.prisma.contract.findUnique({ where: { id: contractId }, select: { supplierId: true } });
      if (c) await this.fillSupplierInn(c.supplierId, ex, userId, userEmail);
    }
    return doc;
  }

  /**
   * ИНН (СТИР) поставщика из файла записывается в реестр, если там его нет, название в файле совпадает
   * с поставщиком договора и этот ИНН не принадлежит другому поставщику.
   */
  async fillSupplierInn(supplierId: string, ex: Extracted, userId: string, userEmail: string) {
    if (!ex.supplierInn || !/^(?:\d{9}|\d{14})$/.test(ex.supplierInn)) return;
    const sup = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!sup || sup.taxId) return;
    const a = ex.supplierName ? supplierMatchKey(ex.supplierName) : '', b = supplierMatchKey(sup.name);
    if (a.length < 4 || b.length < 4 || !(a.includes(b) || b.includes(a))) return;
    if (await this.prisma.supplier.findFirst({ where: { taxId: ex.supplierInn, id: { not: sup.id } }, select: { id: true } })) return;
    await this.prisma.supplier.update({ where: { id: sup.id }, data: { taxId: ex.supplierInn } });
    await this.audit.log({ userId, userEmail, action: 'supplier.update', entity: 'Supplier', entityId: sup.id, before: { taxId: null }, after: { taxId: ex.supplierInn }, meta: { via: 'contract-file' } });
  }

  private pending = new Map<string, PendingFile>();
  stashFile(p: Omit<PendingFile, 'at'>) {
    const now = Date.now();
    for (const [k, v] of this.pending) if (now - v.at > PENDING_TTL_MS) { this.pending.delete(k); unlink(v.file.path).catch(() => undefined); }
    const token = randomBytes(18).toString('base64url');
    this.pending.set(token, { ...p, at: now });
    return token;
  }
  /** Вернуть взятый файл в ожидание под тем же токеном (операция не состоялась — пользователь повторит). */
  restashFile(token: string, p: PendingFile) { this.pending.set(token, { ...p, at: Date.now() }); }
  takeFile(token: string, userId: string) {
    const p = this.pending.get(token);
    if (!p || p.userId !== userId || Date.now() - p.at > PENDING_TTL_MS) throw new BadRequestException('Файл устарел — загрузите договор ещё раз');
    this.pending.delete(token);
    return p;
  }

  async template(): Promise<MemoTemplate> {
    const s = await this.prisma.appSetting.findUnique({ where: { key: 'memoTemplate' } });
    const r = TemplateSchema.partial().safeParse(s?.value ?? {});
    return { ...DEFAULT_TEMPLATE, ...(r.success ? r.data : {}) } as MemoTemplate;
  }

  async saveTemplate(value: MemoTemplate, userId: string) {
    await this.prisma.appSetting.upsert({ where: { key: 'memoTemplate' }, create: { key: 'memoTemplate', value: value as object, updatedById: userId }, update: { value: value as object, updatedById: userId } });
  }

  /** Сколько раз по договору уже платили: подтверждённые платежи приложения + увеличения «Оплачено» из таблицы (не меньше 1, если оплачено > 0). */
  async paymentEvents(contractId: string, paid: Prisma.Decimal | string): Promise<number> {
    const [pays, sheet] = await Promise.all([
      this.prisma.payment.count({ where: { contractId, status: 'APPROVED', kind: 'PAYMENT', reversesPaymentId: null } }),
      this.prisma.sheetChange.findMany({ where: { contractId, kind: 'PAID', revertedAt: null }, select: { fromValue: true, toValue: true } }),
    ]);
    const ups = sheet.filter((c) => { try { return dec(c.toValue ?? '0').gt(dec(c.fromValue ?? '0')); } catch { return false; } }).length;
    const n = pays + ups;
    return n === 0 && dec(paid.toString()).gt(0) ? 1 : n;
  }

  async contractState(contractId: string): Promise<ContractState> {
    const c = await this.prisma.contract.findUnique({ where: { id: contractId }, include: contractInclude });
    if (!c) throw new NotFoundException('Договор не найден');
    const net = (await netPaidMap(this.prisma, [c.id])).get(c.id) ?? null;
    const d = contractDebt({ ...c, newPaid: net });
    const [events, memos, open] = await Promise.all([
      this.paymentEvents(c.id, d.totalPaid.toString()),
      this.prisma.paymentMemo.count({ where: { status: 'ACTIVE', OR: [{ contractId: c.id }, { lines: { some: { contractId: c.id } } }] } }),
      this.prisma.paymentRequest.aggregate({ where: { contractId: c.id, status: { in: ['REQUESTED', 'APPROVED'] } }, _sum: { amount: true } }),
    ]);
    const pending = money(open._sum.amount?.toString() ?? '0');
    // Уже запрошенное считается «почти оплаченным»: предлагаем только то, что ещё не просили
    const s = suggest({ amount: c.amount.toString(), paid: dec(d.totalPaid.toString()).plus(pending), paymentEvents: events, memos, terms: (c.paymentTerms as PaymentTerm[] | null) ?? [] });
    return { contract: c, suggestion: { ...s, paid: money(d.totalPaid.toString()).toFixed(2) }, pending: pending.toFixed(2) };
  }

  // ───────── Для команд бота ─────────

  /** Договоры по номеру, поставщику, ИНН или товару — с остатком долга (для /find и /debt). */
  async botSearch(text: string | null, u?: ScopeUser) {
    const q = (text ?? '').trim().slice(0, 100);
    if (text !== null && q.length < 2) return [];
    // Регистр кириллицы в базе не сравнивается — ищем здесь: каждое слово должно встретиться в номере, товаре, проекте, поставщике или ИНН
    // «Как угодно»: Шариф стил = Sharif Steel = Ырфкша Ыеууд = Ifhba cnbk; лучшие совпадения — первыми
    const all = await this.prisma.contract.findMany({ where: { status: 'ACTIVE', ...(u ? contractScope(u) : {}) }, include: { supplier: { select: { id: true, name: true, taxId: true, aliases: { select: { alias: true } } } } }, orderBy: { createdAt: 'desc' } });
    const list = fuzzyFilter(all, q, contractSearchText, { sort: true });
    const net = await netPaidMap(this.prisma, list.map((c) => c.id));
    return list.map((c) => {
      const d = contractDebt({ ...c, newPaid: net.get(c.id) ?? null });
      return { id: c.id, number: c.number, contractDate: c.contractDate, supplier: c.supplier, goods: c.goods, currency: c.currency, amount: c.amount.toFixed(2), paid: money(d.totalPaid.toString()).toFixed(2), debt: d.debt.toFixed(2) };
    });
  }

  /** Плановые платежи на неделю (по календарю платежей), крупные сначала. */
  async botWeek(year: number, month: number, week: number, u?: ScopeUser) {
    const plans = await this.prisma.planEntry.findMany({ where: { year, month, week, contract: { status: 'ACTIVE', ...(u ? contractScope(u) : {}) } }, include: { contract: { include: contractInclude } }, orderBy: { amount: 'desc' } });
    return plans.map((p) => ({ contractId: p.contractId, number: p.contract.number, supplier: p.contract.supplier.name, amount: p.amount.toFixed(2), currency: p.currency, note: p.note }));
  }

  /** Последние записки сотрудника — со статусом заявки и тем, сколько по ней уже оплачено (платежи приложения и рост «Оплачено» в таблице). */
  async botMyMemos(userId: string, take = 5) {
    const ms = await this.prisma.paymentMemo.findMany({ where: { createdById: userId }, orderBy: { createdAt: 'desc' }, take, include: { contract: { include: contractInclude }, lines: { select: { amount: true, currency: true, requestId: true, contractId: true } } } });
    const reqs = await this.prisma.paymentRequest.findMany({ where: { id: { in: ms.flatMap((m) => [m.requestId, ...m.lines.map((l) => l.requestId)]).filter(Boolean) as string[] } }, select: { id: true, status: true } });
    const st = new Map(reqs.map((r) => [r.id, r.status]));
    const cover = await requestCoverage(this.prisma, ms.flatMap((m) => [m.contractId, ...m.lines.map((l) => l.contractId)]));
    return ms.map((m) => {
      const parts = [{ amount: m.amount, currency: m.currency, requestId: m.requestId }, ...m.lines];
      const sums = new Map<string, Prisma.Decimal>(), paid = new Map<string, Prisma.Decimal>();
      let all = parts.length > 0, any = false;
      for (const x of parts) {
        sums.set(x.currency, (sums.get(x.currency) ?? new Prisma.Decimal(0)).plus(x.amount));
        const status = x.requestId ? st.get(x.requestId) : undefined;
        const cv = x.requestId ? cover.get(x.requestId) : undefined;
        const got = status === 'PAID' ? x.amount : new Prisma.Decimal(cv?.paid ?? 0);
        if (got.gt(0)) { any = true; paid.set(x.currency, (paid.get(x.currency) ?? new Prisma.Decimal(0)).plus(got)); }
        if (!(status === 'PAID' || cv?.state === 'PAID')) all = false;
      }
      const payState = all ? 'PAID' : any ? 'PARTIAL' : 'NONE';
      return {
        id: m.id, number: m.number, memoDate: m.memoDate, status: m.status, requestStatus: (m.requestId && st.get(m.requestId)) || null, supplier: m.contract.supplier.name, contractNo: m.contract.number, lines: 1 + m.lines.length,
        totals: [...sums].map(([currency, a]) => ({ currency, amount: a.toFixed(2) })), payState,
        paid: [...paid].map(([currency, a]) => ({ currency, amount: a.toFixed(2) })), url: this.publicUrl(m.viewToken),
      };
    });
  }

  /** Поиск договоров по номеру (и, если указан, по ИНН или названию поставщика). Только действующие. */
  async findContracts(q: FileQuery, u?: ScopeUser) {
    return (await this.matchFileFor(q, u)).hits;
  }

  /**
   * matchFile с учётом видимости: договоры, которых пользователь не видит (заведены другим сотрудником), из подсказок убираются,
   * а hidden говорит, что такой договор в реестре есть — чтобы не предлагать завести дубль.
   */
  async matchFileFor(q: FileQuery, u?: ScopeUser) {
    const r = await this.matchFile(q);
    if (!u || seesAllContracts(u) || !r.hits.length) return { ...r, hidden: 0 };
    const ok = new Set((await this.prisma.contract.findMany({ where: { id: { in: r.hits.map((h) => h.id) }, ...contractScope(u) }, select: { id: true } })).map((c) => c.id));
    const hits = r.hits.filter((h) => ok.has(h.id));
    return { ...r, hits, hidden: r.hits.length - hits.length };
  }

  /**
   * Договоры реестра для файла: номер, поставщик, спецификация, прошлые выборы пользователей.
   * - Спецификация: у договора 131 в реестре строки «Спецификация №10…№26» — файл «Спецификация №30 к договору №131» берёт только №30;
   *   если такой нет — это новая спецификация (newSpec), а не выбор из 17 чужих.
   * - Память: если раньше для такого же файла (номер + спецификация + поставщик) выбрали договор вручную — он находится сразу.
   */
  async matchFile(q: FileQuery): Promise<{ hits: Hit[]; newSpec: { specs: string[]; supplierId: string | null } | null; remembered: boolean }> {
    const key = normContractNo(q.number);
    if (!key) return { hits: [], newSpec: null, remembered: false };
    const mem = await this.recall(q);
    if (mem) {
      const c = await this.prisma.contract.findFirst({ where: { id: mem, status: 'ACTIVE' }, include: contractInclude });
      if (c) return { hits: [{ ...c, sure: true }], newSpec: null, remembered: true };
    }
    const all = await this.prisma.contract.findMany({ where: { status: 'ACTIVE', number: { not: null } }, include: { supplier: { select: { id: true, name: true, taxId: true, aliases: { select: { alias: true } } } } } });
    const inns = new Set([q.inn, ...(q.inns ?? [])].filter(Boolean) as string[]);
    const nameKey = q.supplierName ? supplierMatchKey(q.supplierName) : '';
    // Поставщик из файла: true — тот же, false — другой, null — сравнить не с чем. Названия, выученные из прошлых выборов (псевдонимы), тоже считаются.
    const sameSupplier = (c: (typeof all)[number]): boolean | null => {
      if (inns.size && c.supplier.taxId) return inns.has(c.supplier.taxId);
      if (nameKey.length >= 4) {
        return [c.supplier.name, ...c.supplier.aliases.map((a) => a.alias)].some((n) => {
          const s = supplierMatchKey(n);
          return s.length >= 4 && (s.includes(nameKey) || nameKey.includes(s));
        });
      }
      return null;
    };
    const keys = (c: (typeof all)[number]) => contractNoKeys(c.number);
    // Точное совпадение номера; «похожий» номер (1241 ↔ 1241Ш) — только если совпал и поставщик: иначе 1703-8 находил №170
    let hits = all.filter((c) => keys(c).includes(key)).map((c) => ({ ...c, sure: sameSupplier(c) !== false }));
    if (!hits.length) {
      hits = all.filter((c) => keys(c).some((n) => n.length >= 3 && (n.startsWith(key) || key.startsWith(n)) && Math.abs(n.length - key.length) <= 2) && sameSupplier(c) === true)
        .map((c) => ({ ...c, sure: true }));
    }
    if (hits.length > 1) {
      const bySupplier = hits.filter((c) => sameSupplier(c) === true);
      if (bySupplier.length) hits = bySupplier;
    }
    // Спецификация: сравниваем номер (и дату, если есть в обоих) со строками-спецификациями реестра
    let newSpec: { specs: string[]; supplierId: string | null } | null = null;
    const spec = q.specNo?.trim().toLowerCase();
    if (spec) {
      const withSpec = hits.filter((c) => specOf(c.number));
      if (withSpec.length) {
        const same = withSpec.filter((c) => specOf(c.number)!.no === spec);
        if (same.length) {
          const dateOf = (c: (typeof all)[number]) => specOf(c.number)!.date ?? (c.contractDate ? c.contractDate.toISOString().slice(0, 10) : null);
          hits = same.map((c) => ({ ...c, sure: c.sure && (!q.specDate || !dateOf(c) || dateOf(c) === q.specDate) }));
        } else {
          const own = withSpec.filter((c) => c.sure);
          newSpec = { specs: [...new Set(withSpec.map((c) => specOf(c.number)!.no))].sort((a, b) => parseInt(a) - parseInt(b)), supplierId: own[0]?.supplier.id ?? null };
          hits = [];
        }
      }
    }
    return { hits: hits.slice(0, 8).map(({ supplier: { aliases: _a, ...supplier }, ...c }) => ({ ...c, supplier })), newSpec, remembered: false };
  }

  // ───────── «Исполнитель» и срок оплаты (колонки Google Таблицы) ─────────

  /**
   * Варианты для «Исполнителя»: имена из реестра (чаще встречающиеся — первыми). Предлагаемый — тот, кого этот
   * сотрудник выбирал в прошлый раз, иначе имя из реестра, которое есть в его ФИО («Юсуф» в «Адилов Юсуф»).
   */
  async executorChoices(userId: string): Promise<{ suggested: string | null; remembered: string | null; list: string[] }> {
    const rows = await this.prisma.contract.groupBy({ by: ['executor'], where: { status: 'ACTIVE', executor: { not: null } }, _count: { _all: true } });
    const list = rows.filter((r) => r.executor && r.executor.trim()).sort((a, b) => b._count._all - a._count._all).map((r) => r.executor!.trim());
    const mem = ((await this.prisma.appSetting.findUnique({ where: { key: 'docBotExecutor' } }))?.value as Record<string, string> | null)?.[userId] ?? null;
    let suggested = mem;
    if (!suggested) {
      const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, memoName: true } });
      const words = `${u?.memoName ?? ''} ${u?.name ?? ''}`.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
      suggested = list.find((e) => words.includes(e.toLowerCase().split(/\s+/)[0]!)) ?? null;
    }
    const top = [...new Set([...(suggested ? [suggested] : []), ...list])].slice(0, 8);
    return { suggested, remembered: mem, list: top };
  }

  async rememberExecutor(userId: string, name: string) {
    const row = await this.prisma.appSetting.findUnique({ where: { key: 'docBotExecutor' } });
    const m = { ...((row?.value as Record<string, string> | null) ?? {}), [userId]: name };
    await this.prisma.appSetting.upsert({ where: { key: 'docBotExecutor' }, create: { key: 'docBotExecutor', value: m }, update: { value: m } });
  }

  /** Плановый платёж на неделю (календарь платежей → колонка недели в Google Таблице). Если на эту неделю уже есть план — сумма добавляется. */
  async planPayment(contractId: string, w: { year: number; month: number; week: number }, amount: string, note: string, userId: string, userEmail: string) {
    const c = await this.prisma.contract.findUniqueOrThrow({ where: { id: contractId }, select: { id: true, currency: true } });
    const key = { contractId_year_month_week: { contractId, year: w.year, month: w.month, week: w.week } };
    const before = await this.prisma.planEntry.findUnique({ where: key });
    const p = before
      ? await this.prisma.planEntry.update({ where: key, data: { amount: money(before.amount.toString()).plus(amount).toFixed(2), note: [before.note, note].filter(Boolean).join('; ').slice(0, 500), source: 'MANUAL' } })
      : await this.prisma.planEntry.create({ data: { contractId, year: w.year, month: w.month, week: w.week, amount: money(amount).toFixed(2), currency: c.currency, source: 'MANUAL', note } });
    await this.audit.log({ userId, userEmail, action: before ? 'plan.update' : 'plan.create', entity: 'PlanEntry', entityId: p.id, before: before ? { amount: before.amount.toFixed(2) } : undefined, after: { year: p.year, month: p.month, week: p.week, amount: p.amount.toFixed(2) }, meta: { contractId, via: 'doc-bot' } });
    return p;
  }

  // ───────── Самообучение бота: что пользователь выбрал вручную, запоминается ─────────

  private memKey(q: FileQuery) {
    const who = q.inn || (q.supplierName ? supplierMatchKey(q.supplierName) : '');
    const no = normContractNo(q.number);
    return no && who ? `${no}|${q.specNo?.toLowerCase() ?? ''}|${q.date ?? ''}|${who}` : null;
  }
  private async recall(q: FileQuery): Promise<string | null> {
    const k = this.memKey(q);
    if (!k) return null;
    const m = (await this.prisma.appSetting.findUnique({ where: { key: 'docBotMemory' } }))?.value as Record<string, string> | null;
    return m?.[k] ?? null;
  }

  /**
   * Запоминает выбор пользователя для файла: (1) номер + спецификация + поставщик из файла → договор — в следующий раз без вопросов;
   * (2) ИНН из файла — поставщику, у которого ИНН ещё нет (если он не занят другим); (3) название поставщика из файла — как псевдоним.
   * Возвращает строки «что выучил» для ответа пользователю.
   */
  async learn(contractId: string, ex: Extracted, userId: string, userEmail: string, manual: boolean): Promise<string[]> {
    const c = await this.prisma.contract.findUnique({ where: { id: contractId }, include: { supplier: { include: { aliases: true } } } });
    if (!c) return [];
    const out: string[] = [];
    const q: FileQuery = { number: ex.contractNumber, inn: ex.supplierInn, supplierName: ex.supplierName, specNo: ex.specNo, date: ex.contractDate };
    // (1) Выбор вручную (из списка или номером) — запоминаем соответствие «такой файл → этот договор»
    const k = manual ? this.memKey(q) : null;
    if (k) {
      const row = await this.prisma.appSetting.findUnique({ where: { key: 'docBotMemory' } });
      const m = { ...((row?.value as Record<string, string> | null) ?? {}) };
      if (m[k] !== contractId) {
        m[k] = contractId;
        const ks = Object.keys(m);
        for (const old of ks.slice(0, Math.max(0, ks.length - 3000))) delete m[old]; // не растёт бесконечно
        await this.prisma.appSetting.upsert({ where: { key: 'docBotMemory' }, create: { key: 'docBotMemory', value: m }, update: { value: m } });
      }
    }
    // (2) ИНН
    if (ex.supplierInn && !c.supplier.taxId && /^(?:\d{9}|\d{14})$/.test(ex.supplierInn)) {
      const busy = await this.prisma.supplier.findFirst({ where: { taxId: ex.supplierInn, id: { not: c.supplierId } }, select: { id: true } });
      if (!busy) {
        await this.prisma.supplier.update({ where: { id: c.supplierId }, data: { taxId: ex.supplierInn } });
        await this.audit.log({ userId, userEmail, action: 'supplier.update', entity: 'Supplier', entityId: c.supplierId, before: { taxId: null }, after: { taxId: ex.supplierInn }, meta: { via: 'doc-bot-learn' } });
        out.push(`ИНН ${ex.supplierInn} — поставщику ${c.supplier.name}`);
      }
    }
    // (3) Название из файла как псевдоним поставщика (если ещё не узнаётся)
    if (ex.supplierName) {
      const k2 = supplierMatchKey(ex.supplierName);
      const known = [c.supplier.name, ...c.supplier.aliases.map((a) => a.alias)].some((n) => { const s = supplierMatchKey(n); return s === k2 || (s.length >= 4 && k2.length >= 4 && (s.includes(k2) || k2.includes(s))); });
      const exactKey = supplierExactKey(ex.supplierName);
      if (!known && k2.length >= 3 && exactKey && !(await this.prisma.supplierAlias.findUnique({ where: { exactKey } }))) {
        await this.prisma.supplierAlias.create({ data: { supplierId: c.supplierId, alias: ex.supplierName.slice(0, 300), exactKey, source: 'BOT' } });
        out.push(`«${ex.supplierName}» — это ${c.supplier.name}`);
      }
    }
    return out;
  }

  /** Находит или создаёт поставщика (по ИНН, затем по названию) и создаёт договор из данных файла. */
  /**
   * Не дубль ли это: тот же файл уже прикреплён к договору, или в реестре есть договор с тем же номером у того же
   * поставщика (уверенное совпадение). Возвращает найденный договор и причину; visible — виден ли он пользователю.
   */
  async findDuplicate(ex: Extracted, sha256: string | null | undefined, u: ScopeUser): Promise<{ id: string; number: string | null; supplier: string; reason: 'file' | 'number'; visible: boolean } | null> {
    if (sha256) {
      const d = await this.prisma.contractDocument.findFirst({ where: { sha256, deletedAt: null, contract: { status: 'ACTIVE' } }, include: { contract: { select: { id: true, number: true, supplier: { select: { name: true } } } } } });
      if (d) {
        const visible = !!(await this.prisma.contract.findFirst({ where: { AND: [{ id: d.contract.id }, contractScope(u)] }, select: { id: true } }));
        return { id: d.contract.id, number: d.contract.number, supplier: d.contract.supplier.name, reason: 'file', visible };
      }
    }
    const m = await this.matchFileFor({ number: ex.contractNumber, inn: ex.supplierInn, inns: ex.supplierInns, supplierName: ex.supplierName, specNo: ex.specNo, specDate: ex.specDate, date: ex.contractDate }, u);
    const hit = m.hits.find((h) => h.sure);
    return hit ? { id: hit.id, number: hit.number, supplier: hit.supplier.name, reason: 'number', visible: true } : null;
  }

  async createContractFromExtract(ex: Extracted, userId: string, userEmail: string, supplierId?: string | null, executor?: string | null) {
    if (!ex.contractNumber || !ex.supplierName || !ex.amount || !ex.currency) throw new BadRequestException('Не хватает данных: нужны номер, поставщик, сумма и валюта договора');
    const amount = money(ex.amount);
    if (amount.lte(0)) throw new BadRequestException('Сумма договора должна быть больше нуля');
    // Новая спецификация к договору, который уже есть в реестре, — тот же поставщик, что у прошлых спецификаций
    let sup = supplierId ? await this.prisma.supplier.findFirst({ where: { id: supplierId, status: 'ACTIVE' } }) : null;
    if (!sup && ex.supplierInn) sup = await this.prisma.supplier.findFirst({ where: { taxId: ex.supplierInn, status: 'ACTIVE' } });
    if (!sup) {
      const k = supplierMatchKey(ex.supplierName);
      const cands = await this.prisma.supplier.findMany({ where: { status: 'ACTIVE' }, include: { aliases: true } });
      sup = cands.find((s) => supplierMatchKey(s.name) === k || s.aliases.some((a) => supplierMatchKey(a.alias) === k)) ?? null;
    }
    if (!sup) {
      sup = await this.prisma.supplier.create({ data: { name: ex.supplierName, taxId: ex.supplierInn, aliases: { create: { alias: ex.supplierName, exactKey: supplierExactKey(ex.supplierName), source: 'MANUAL' } } } });
      await this.audit.log({ userId, userEmail, action: 'supplier.create', entity: 'Supplier', entityId: sup.id, after: sup, meta: { via: 'doc-bot' } });
    }
    const c = await this.prisma.contract.create({
      data: {
        // Номер — как в реестре: «Договор №230 от 11.12.2026» (если в файле только «230»)
        // Спецификация — как в реестре: «Спецификация №30 от 11.12.2026 к договору №131 от 09.06.2026», дата — дата спецификации
        supplierId: sup.id, number: ex.specNo ? specContractNo(ex) : fullContractNo(ex.contractNumber, ex.contractDate),
        contractDate: isoDate(ex.specNo ? ex.specDate : ex.contractDate) ? new Date((ex.specNo ? ex.specDate : ex.contractDate)!) : null,
        project: ex.orderNo, executor: executor?.trim().slice(0, 100) || null, goods: ex.goods?.slice(0, 500) ?? null, amount: amount.toFixed(2), currency: ex.currency, openingPaid: '0',
        identityKey: `manual:${randomBytes(16).toString('hex')}`, createdById: userId, paymentTerms: ex.paymentTerms.length ? (ex.paymentTerms as object[]) : undefined,
      },
    });
    await this.audit.log({ userId, userEmail, action: 'contract.create', entity: 'Contract', entityId: c.id, after: c, meta: { via: 'doc-bot' } });
    if (ex.items?.length) await this.prices.rememberItems(c.id, ex.items);
    return c;
  }

  /** Сохраняет график оплаты из файла, если у договора его ещё нет. */
  async rememberTerms(contractId: string, terms: PaymentTerm[]) {
    if (!terms.length) return;
    await this.prisma.contract.updateMany({ where: { id: contractId, paymentTerms: { equals: Prisma.AnyNull } }, data: { paymentTerms: terms as object[] } });
  }

  /** Сумма, процент и этап по выбору пользователя (вариант из предложения или свой ввод). */
  resolveChoice(st: ContractState, choice: MemoChoice) {
    const s = st.suggestion;
    if ('option' in choice) {
      const o = s.options.find((x) => x.key === choice.option);
      if (!o) throw new BadRequestException('Этот вариант больше не доступен — обновите данные');
      return { amount: o.amount, percent: o.percent, stage: o.stage };
    }
    const r = parseCustom(choice.custom, s);
    if ('error' in r) throw new BadRequestException(r.error);
    return r;
  }

  // ───────── Данные сотрудника для записок (спрашиваются один раз) ─────────

  async memoProfile(userId: string): Promise<MemoProfile> {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, memoName: true, workPhone: true, memoPrefix: true, memoNextSeq: true } });
    if (!u) throw new NotFoundException('Пользователь не найден');
    const complete = !!(u.memoName && u.workPhone && u.memoNextSeq);
    return { name: u.memoName, phone: u.workPhone, prefix: u.memoPrefix ?? '', next: u.memoNextSeq, nextNumber: u.memoNextSeq ? `${u.memoPrefix ?? ''}${u.memoNextSeq}` : null, complete, suggestName: u.name };
  }

  /** Проверка и сохранение ФИО, телефона и номера, с которого продолжить записки («CO-3081»). Любое поле можно не передавать. */
  async setMemoProfile(userId: string, d: { name?: string; phone?: string; start?: string }, userEmail = '') {
    const data: { memoName?: string; workPhone?: string; memoPrefix?: string; memoNextSeq?: number } = {};
    if (d.name !== undefined) data.memoName = checkMemoName(d.name);
    if (d.phone !== undefined) data.workPhone = checkPhone(d.phone);
    if (d.start !== undefined) {
      const st = parseMemoStart(d.start);
      const other = await this.prisma.user.findFirst({ where: { id: { not: userId }, memoPrefix: st.prefix, memoNextSeq: { not: null } }, select: { name: true } });
      if (other) throw new BadRequestException(`Префикс «${st.prefix || 'без префикса'}» уже у сотрудника ${other.name} — у каждого своя серия, выберите другой (например ${st.prefix ? st.prefix.replace(/-?$/, '') + '2-' : 'A-'}${st.seq})`);
      const busy = await this.prisma.paymentMemo.findUnique({ where: { number: `${st.prefix}${st.seq}` }, select: { createdById: true } });
      if (busy && busy.createdById !== userId) throw new BadRequestException(`Номер ${st.prefix}${st.seq} уже занят другой запиской — укажите следующий свободный`);
      data.memoPrefix = st.prefix; data.memoNextSeq = st.seq;
    }
    await this.prisma.user.update({ where: { id: userId }, data });
    await this.audit.log({ userId, userEmail, action: 'memo.profile', entity: 'User', entityId: userId, after: data });
    return this.memoProfile(userId);
  }

  /**
   * Новая записка или ещё один договор в уже созданную (appendTo): у каждой строки своя заявка на оплату.
   * Добавлять можно только в свою действующую записку, пока по ней ничего не оплачено.
   */
  async create(p: { contractId: string; choice: MemoChoice; userId: string; userName: string; userEmail: string; source: 'WEB' | 'BOT'; orderNo?: string | null; documentId?: string | null; extracted?: object | null; ip?: string | null; appendTo?: string | null }) {
    const r = await this.prisma.$transaction(async (tx) => {
      // Один создатель записок за раз: номер по порядку и проверка остатка без гонок
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('payment-memo'))`;
      const parent = p.appendTo ? await tx.paymentMemo.findUnique({ where: { id: p.appendTo }, include: { lines: { select: { contractId: true, requestId: true, position: true } } } }) : null;
      if (p.appendTo) {
        if (!parent) throw new NotFoundException('Записка не найдена');
        if (parent.createdById !== p.userId) throw new ForbiddenException('Добавлять договоры можно только в свою записку');
        if (parent.status !== 'ACTIVE') throw new BadRequestException(`Записка ${parent.number} отменена — создайте новую`);
        if ([parent.contractId, ...parent.lines.map((l) => l.contractId)].includes(p.contractId)) throw new BadRequestException(`Этот договор уже есть в записке ${parent.number}`);
        if (1 + parent.lines.length >= MEMO_MAX_LINES) throw new BadRequestException(`В записке ${parent.number} уже ${MEMO_MAX_LINES} договоров — начните новую`);
        const reqIds = [parent.requestId, ...parent.lines.map((l) => l.requestId)].filter(Boolean) as string[];
        if (await tx.paymentRequest.count({ where: { id: { in: reqIds }, status: 'PAID' } })) throw new BadRequestException(`По записке ${parent.number} уже есть оплата — добавьте договор в новую записку`);
        if (await tx.memoApproval.count({ where: { memoId: parent.id, status: { in: ['APPROVED', 'REJECTED'] } } })) throw new BadRequestException(`Записка ${parent.number} уже на согласовании — добавьте договор в новую записку`);
      }
      const u = await tx.user.findUnique({ where: { id: p.userId }, select: { memoName: true, workPhone: true, memoPrefix: true, memoNextSeq: true } });
      if (!u?.memoName || !u.workPhone || !u.memoNextSeq) throw new BadRequestException({ message: 'Сначала укажите ФИО, рабочий телефон и номер, с которого продолжить записки', code: 'MEMO_PROFILE_REQUIRED' });
      const st = await this.contractState(p.contractId);
      if (st.contract.status !== 'ACTIVE') throw new BadRequestException('Договор в архиве');
      const ch = this.resolveChoice(st, p.choice);
      const amount = money(ch.amount);
      if (amount.lte(0)) throw new BadRequestException('Сумма должна быть больше нуля');
      if (amount.gt(st.suggestion.remaining)) throw new BadRequestException(`Сумма больше остатка по договору (${fmtAmount(st.suggestion.remaining)})`);
      const today = memoToday();
      const note = memoNote(ch.percent, ch.stage);
      const orderNo = (p.orderNo ?? st.contract.project)?.trim() || null;
      if (parent) {
        const position = Math.max(1, ...parent.lines.map((l) => l.position)) + 1;
        const req = await tx.paymentRequest.create({ data: { contractId: st.contract.id, amount: amount.toFixed(2), currency: st.contract.currency, dueDate: new Date(today), comment: `Служебная записка ${parent.number} (строка ${position}): ${note}`, createdById: p.userId } });
        const line = await tx.paymentMemoLine.create({
          data: { memoId: parent.id, position, contractId: st.contract.id, amount: amount.toFixed(2), currency: st.contract.currency, percent: ch.percent, stage: ch.stage, note, orderNo, requestId: req.id, documentId: p.documentId ?? null, extracted: (p.extracted ?? undefined) as object | undefined },
        });
        const { lines: _l, ...memo } = parent;
        return { memo, line };
      }
      // Своя серия сотрудника; номер, уже занятый старой запиской, пропускается
      const prefix = u.memoPrefix ?? '';
      let seq = u.memoNextSeq;
      while (await tx.paymentMemo.findUnique({ where: { number: `${prefix}${seq}` }, select: { id: true } })) seq++;
      const number = `${prefix}${seq}`;
      await tx.user.update({ where: { id: p.userId }, data: { memoNextSeq: seq + 1 } });
      const req = await tx.paymentRequest.create({ data: { contractId: st.contract.id, amount: amount.toFixed(2), currency: st.contract.currency, dueDate: new Date(today), comment: `Служебная записка ${number}: ${note}`, createdById: p.userId } });
      const memo = await tx.paymentMemo.create({
        data: {
          seq, number, memoDate: new Date(today), contractId: st.contract.id, amount: amount.toFixed(2), currency: st.contract.currency, percent: ch.percent, stage: ch.stage, note,
          orderNo, responsible: `${u.memoName}\n${u.workPhone}`, createdById: p.userId, viewToken: randomBytes(24).toString('base64url'),
          requestId: req.id, documentId: p.documentId ?? null, source: p.source, extracted: (p.extracted ?? undefined) as object | undefined,
        },
      });
      return { memo, line: null };
    }, { timeout: 20_000 });
    if (r.line) await this.audit.log({ userId: p.userId, userEmail: p.userEmail, action: 'memo.add_line', entity: 'PaymentMemo', entityId: r.memo.id, after: r.line, meta: { source: p.source }, ip: p.ip ?? null });
    else await this.audit.log({ userId: p.userId, userEmail: p.userEmail, action: 'memo.create', entity: 'PaymentMemo', entityId: r.memo.id, after: r.memo, meta: { source: p.source }, ip: p.ip ?? null });
    return { ...r.memo, addedLine: r.line?.position ?? null };
  }

  async cancel(id: string, userId: string, userEmail: string, ip: string | null) {
    const m = await this.prisma.paymentMemo.findUnique({ where: { id } });
    if (!m) throw new NotFoundException('Записка не найдена');
    if (m.status !== 'ACTIVE') throw new BadRequestException('Записка уже отменена');
    await this.prisma.$transaction(async (tx) => {
      await tx.paymentMemo.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledById: userId } });
      const lines = await tx.paymentMemoLine.findMany({ where: { memoId: id }, select: { requestId: true } });
      const reqIds = [m.requestId, ...lines.map((l) => l.requestId)].filter(Boolean) as string[];
      if (reqIds.length) await tx.paymentRequest.updateMany({ where: { id: { in: reqIds }, status: { in: ['REQUESTED', 'APPROVED'] } }, data: { status: 'CANCELLED' } });
    });
    await this.audit.log({ userId, userEmail, action: 'memo.cancel', entity: 'PaymentMemo', entityId: id, before: m, ip });
  }

  /**
   * Безвозвратное удаление ОТМЕНЁННОЙ записки вместе с её строками и заявками на оплату (они уже отменены/отклонены).
   * Нельзя, если по какой-то строке есть оплата (заявка оплачена или к ней привязан платёж) — такую записку оставляем для истории.
   */
  async remove(id: string, userId: string, userEmail: string, ip: string | null) {
    const m = await this.prisma.paymentMemo.findUnique({ where: { id }, include: { lines: { select: { requestId: true } } } });
    if (!m) throw new NotFoundException('Записка не найдена');
    if (m.status !== 'CANCELLED') throw new BadRequestException('Удалить можно только отменённую записку — сначала отмените её');
    const reqIds = [m.requestId, ...m.lines.map((l) => l.requestId)].filter(Boolean) as string[];
    const paid = await this.prisma.paymentRequest.count({ where: { id: { in: reqIds }, OR: [{ status: 'PAID' }, { paymentId: { not: null } }] } });
    if (paid) throw new ConflictException(`По записке ${m.number} есть оплата — удалить её нельзя`);
    await this.prisma.$transaction(async (tx) => {
      await tx.paymentMemoLine.deleteMany({ where: { memoId: id } });
      await tx.paymentMemo.delete({ where: { id } });
      if (reqIds.length) await tx.paymentRequest.deleteMany({ where: { id: { in: reqIds }, status: { in: ['CANCELLED', 'REJECTED', 'REQUESTED', 'APPROVED'] }, paymentId: null } });
    });
    const { lines: _l, ...before } = m;
    await this.audit.log({ userId, userEmail, action: 'memo.delete', entity: 'PaymentMemo', entityId: id, before, meta: { requests: reqIds.length }, ip });
  }

  /** Строки записки по порядку: строка 1 — сама записка, дальше добавленные договоры. */
  async memoRows(memoId: string) {
    const m = await this.prisma.paymentMemo.findUnique({ where: { id: memoId }, include: { contract: { include: contractInclude }, lines: { orderBy: { position: 'asc' }, include: { contract: { include: contractInclude } } } } });
    if (!m) throw new NotFoundException('Записка не найдена');
    const rows = [
      { position: 1, contract: m.contract, amount: m.amount, currency: m.currency, note: m.note, orderNo: m.orderNo, requestId: m.requestId, documentId: m.documentId, extracted: m.extracted },
      ...m.lines.map((l) => ({ position: l.position, contract: l.contract, amount: l.amount, currency: l.currency, note: l.note, orderNo: l.orderNo, requestId: l.requestId, documentId: l.documentId, extracted: l.extracted })),
    ];
    return { memo: m, rows };
  }

  /** Итог по валютам: [['UZS', '12000000.00'], …] в порядке появления. */
  totals(rows: { amount: Prisma.Decimal; currency: string }[]) {
    const t = new Map<string, Prisma.Decimal>();
    for (const r of rows) t.set(r.currency, (t.get(r.currency) ?? new Prisma.Decimal(0)).plus(r.amount));
    return [...t.entries()];
  }

  async pdf(memoId: string) {
    const { print, number } = await this.printData(memoId);
    return { buf: await renderMemoPdf(print, await this.template()), filename: `${number}.pdf` };
  }

  /** Записки за период одним PDF (по одному экземпляру, подряд). */
  async archivePdf(memoIds: string[], title: string) {
    const prints: MemoPrint[] = [];
    for (const id of memoIds) prints.push((await this.printData(id)).print);
    return renderMemosArchivePdf(prints, await this.template(), title);
  }

  private qrKeyP: Promise<Buffer> | null = null;
  /** Ключ подписи QR-кодов на бланках (создаётся один раз, хранится в базе). */
  private qrKey() {
    this.qrKeyP ??= (async () => {
      const row = await this.prisma.appSetting.findUnique({ where: { key: 'memoQrKey' } });
      if (typeof row?.value === 'string') return Buffer.from(row.value, 'base64url');
      await this.prisma.appSetting.upsert({ where: { key: 'memoQrKey' }, create: { key: 'memoQrKey', value: randomBytes(32).toString('base64url') }, update: {} });
      return Buffer.from((await this.prisma.appSetting.findUniqueOrThrow({ where: { key: 'memoQrKey' } })).value as string, 'base64url');
    })().catch((e) => { this.qrKeyP = null; throw e; });
    return this.qrKeyP;
  }

  /** Подпись напечатанного: номер, суммы по валютам и число строк — если записку потом изменили, подпись не сойдётся. */
  private async qrSig(memo: { id: string; number: string }, rows: { amount: Prisma.Decimal; currency: string }[]) {
    const t = this.totals(rows).map(([c, v]) => `${c}:${v.toFixed(2)}`).sort().join(',');
    return createHmac('sha256', await this.qrKey()).update(`${memo.id}|${memo.number}|${t}|${rows.length}`).digest('base64url').slice(0, 10);
  }

  /** Путь страницы проверки для QR-кода: /m/<номер>.<подпись>. */
  async checkPath(memoId: string) {
    const { memo, rows } = await this.memoRows(memoId);
    return `/m/${encodeURIComponent(memo.number)}.${await this.qrSig(memo, rows)}`;
  }

  /**
   * Проверка записки по QR-коду с бумаги: найдена ли, совпадает ли напечатанное с тем, что в системе сейчас
   * (authentic=false — подпись не сошлась: бланк подделан или записку изменили после печати), и её статус.
   */
  async verify(code: string, scope: Prisma.PaymentMemoWhereInput) {
    const i = code.lastIndexOf('.');
    const number = i > 0 ? decodeURIComponent(code.slice(0, i)) : '', sig = i > 0 ? code.slice(i + 1) : '';
    const memo = number ? await this.prisma.paymentMemo.findFirst({ where: { AND: [{ number }, scope] }, select: { id: true } }) : null;
    if (!memo) return { found: false as const };
    const { memo: m, rows } = await this.memoRows(memo.id);
    const want = await this.qrSig(m, rows);
    const a = Buffer.from(want), b = Buffer.from(sig);
    const authentic = a.length === b.length && timingSafeEqual(a, b);
    const reqIds = rows.map((r) => r.requestId).filter(Boolean) as string[];
    const reqs = await this.prisma.paymentRequest.findMany({ where: { id: { in: reqIds } }, select: { status: true, paidAt: true } });
    const approvals = await this.prisma.memoApproval.findMany({ where: { memoId: m.id }, orderBy: { step: 'asc' }, select: { step: true, title: true, status: true, decidedAt: true, reason: true } });
    const author = await this.prisma.user.findUnique({ where: { id: m.createdById }, select: { name: true } });
    return {
      found: true as const, authentic, id: m.id, number: m.number, date: m.memoDate.toISOString().slice(0, 10), status: m.status, author: author?.name ?? null,
      rows: rows.map((r) => ({ contractId: r.contract.id, contract: shownContractNo(r.contract.number) || '—', supplier: r.contract.supplier.name, amount: r.amount.toString(), currency: r.currency, note: r.note })),
      totals: this.totals(rows).map(([currency, sum]) => ({ currency, amount: sum.toString() })),
      requests: { total: reqs.length, approved: reqs.filter((x) => x.status === 'APPROVED' || x.status === 'PAID').length, paid: reqs.filter((x) => x.status === 'PAID').length, rejected: reqs.filter((x) => x.status === 'REJECTED').length },
      approvals,
    };
  }

  private async printData(memoId: string): Promise<{ print: MemoPrint; number: string }> {
    const { memo: m, rows } = await this.memoRows(memoId);
    const currencies = new Set(rows.map((r) => r.currency));
    const mixed = currencies.size > 1;
    const printRows: MemoRow[] = rows.map((r) => {
      const c = r.contract;
      // ИНН (СТИР) поставщика: из реестра, иначе из названия или из файла договора — один раз, отдельной строкой
      const sup = splitSupplierInn(c.supplier.name, c.supplier.taxId || ((r.extracted as { supplierInn?: string | null } | null)?.supplierInn ?? null));
      return {
        contract: memoContractCell(c.number, c.contractDate), supplier: `${sup.name}${sup.inn ? `\nИНН/СТИР: ${sup.inn}` : ''}`,
        orderNo: r.orderNo ?? '', amount: `${fmtAmount(r.amount.toString())}${mixed ? ` ${CUR_SHORT[r.currency] ?? r.currency}` : ''}`, note: r.note,
      };
    });
    const totals = this.totals(rows);
    const print: MemoPrint = {
      number: m.number, date: fmtDateRu(m.memoDate.toISOString().slice(0, 10)), rows: printRows,
      amountTitle: mixed ? 'Сумма оплаты' : AMOUNT_TITLE[m.currency] ?? `Сумма оплаты (${m.currency})`,
      responsible: m.responsible, cancelled: m.status === 'CANCELLED',
      qr: this.appUrl(`/m/${encodeURIComponent(m.number)}.${await this.qrSig(m, rows)}`),
      totals: rows.length > 1 ? totals.map(([cur, sum]) => `Итого${mixed ? ` в ${CUR_SHORT[cur] ?? cur}` : ''}: ${fmtAmount(sum.toString())} ${CUR_SHORT[cur] ?? cur}`) : [],
      words: totals.map(([cur, sum]) => amountInWords(sum.toString(), cur)),
      approvals: (await this.prisma.memoApproval.findMany({ where: { memoId, status: { in: ['APPROVED', 'REJECTED'] } } })).map((a) => ({
        title: a.title, rejected: a.status === 'REJECTED',
        text: `${a.status === 'APPROVED' ? 'согласовано' : 'отклонено'} ${a.decidedAt ? new Intl.DateTimeFormat('ru-RU', { timeZone: process.env.APP_TZ || 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(a.decidedAt).replace(',', '') : ''}`,
      })),
    };
    return { print, number: m.number };
  }

  /**
   * Подробности записки для ответа в Telegram: по каждому договору — остаток после оплаты, файлы (и их копии в Google Drive),
   * строка в Google Таблице и заявка на оплату.
   */
  async details(memoId: string) {
    const { memo, rows } = await this.memoRows(memoId);
    const reqs = new Map((await this.prisma.paymentRequest.findMany({ where: { id: { in: rows.map((r) => r.requestId).filter(Boolean) as string[] } }, select: { id: true, status: true } })).map((x) => [x.id, x.status]));
    const driveOn = await this.driveDocs.connected();
    // Договор, созданный в приложении, сам допишется строкой в таблицу, если включена запись «приложение → таблица»
    const writeBack = !!(await this.prisma.googleSource.findFirst({ where: { writeBack: true }, select: { id: true } }));
    const out = [];
    for (const r of rows) {
      const c = r.contract;
      const st = await this.contractState(c.id);
      const docs = await this.prisma.contractDocument.findMany({ where: { contractId: c.id, deletedAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true, filename: true, driveFileId: true } });
      const doc = (r.documentId && docs.find((d) => d.id === r.documentId)) || null;
      out.push({
        position: r.position, contractId: c.id, number: shownContractNo(c.number), contractDate: c.contractDate && !numberHasDate(shownContractNo(c.number)) ? c.contractDate.toISOString().slice(0, 10) : null,
        ...(({ name, inn }) => ({ supplier: name, inn }))(splitSupplierInn(c.supplier.name, c.supplier.taxId || ((r.extracted as { supplierInn?: string | null } | null)?.supplierInn ?? null))),
        amount: r.amount.toString(), currency: r.currency, note: r.note, remaining: st.suggestion.remaining,
        requestStatus: r.requestId ? reqs.get(r.requestId) ?? null : null,
        documents: docs.length, file: doc ? { filename: doc.filename, driveUrl: doc.driveFileId ? DriveDocsService.url(doc.driveFileId) : null } : null,
        contractUrl: this.appUrl(`/contracts/${c.id}`), sheet: await this.sheetRow(c), sheetPending: !c.sourceRow && !c.sourceBatchId && writeBack,
      });
    }
    return { memo, rows: out, totals: this.totals(rows).map(([cur, sum]) => ({ currency: cur, amount: sum.toString(), words: amountInWords(sum.toString(), cur) })), driveOn };
  }

  appUrl(path: string) {
    const base = loadConfig().APP_BASE_URL?.replace(/\/$/, '');
    return base ? `${base}${path}` : null;
  }

  /**
   * Строка договора в Google Таблице: ссылка прямо на строку (лист и диапазон), если договор есть в таблице.
   * gid листа узнаётся один раз (из таблицы по ссылке или через Sheets API) и запоминается.
   */
  /**
   * Из какой Google Таблицы пришёл договор (таблиц может быть несколько): по загрузке, создавшей строку.
   * Загрузка из файла (не из таблицы) — таблица с тем же листом; если таблица одна — она.
   */
  async sourceOf(batchId: string | null) {
    const batch = batchId ? await this.prisma.importBatch.findUnique({ where: { id: batchId }, select: { sourceId: true, sheetName: true } }) : null;
    if (batch?.sourceId) return this.prisma.googleSource.findUnique({ where: { id: batch.sourceId } });
    const all = await this.prisma.googleSource.findMany({ orderBy: { createdAt: 'asc' } });
    if (all.length <= 1) return all[0] ?? null;
    return all.find((x) => batch?.sheetName && x.sheetName === batch.sheetName) ?? null;
  }

  private gidMiss = new Map<string, number>();
  async sheetRow(c: { sourceRow: number | null; sourceBatchId?: string | null }): Promise<{ row: number; url: string; sheet: string } | null> {
    if (!c.sourceRow) return null;
    const src = await this.sourceOf(c.sourceBatchId ?? null);
    if (!src) return null;
    let gid = src.sheetGid;
    // Не нашли gid (таблица закрыта, нет сети) — 10 минут не пробуем снова, чтобы страница договора не ждала Google
    if (!gid && (this.gidMiss.get(src.id) ?? 0) < Date.now() - 10 * 60_000) {
      const cred = src.credentialId ? await this.prisma.googleCredential.findUnique({ where: { id: src.credentialId } }) : null;
      const token = cred ? await this.google.accessToken(cred.refreshTokenEnc).catch(() => null) : null;
      gid = await this.google.sheetGid(src, token).catch(() => null);
      if (gid) await this.prisma.googleSource.update({ where: { id: src.id }, data: { sheetGid: gid } }).catch(() => undefined);
      else this.gidMiss.set(src.id, Date.now());
    }
    const base = `https://docs.google.com/spreadsheets/d/${src.spreadsheetId}/edit`;
    return { row: c.sourceRow, sheet: src.sheetName, url: gid ? `${base}#gid=${gid}&range=${c.sourceRow}:${c.sourceRow}` : base };
  }

  publicUrl(token: string) {
    const base = loadConfig().APP_BASE_URL?.replace(/\/$/, '');
    return base ? `${base}/api/memos/p/${token}` : `/api/memos/p/${token}`;
  }

  stageLabel(s: string) { return STAGES[s as Stage] ?? s; }
}

/** «230» + 2026-12-11 → «Договор №230 от 11.12.2026»; номер, где уже есть слово «договор»/«спецификация»/«счёт», не меняется. */
const isoDate = (d: string | null | undefined) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);
const ruDate = (d: string | null | undefined) => (d && isoDate(d) ? ` от ${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : '');
/** «Спецификация №30 от 11.12.2026 к договору №131 от 09.06.2026». */
export function specContractNo(ex: Pick<Extracted, 'specNo' | 'specDate' | 'contractNumber' | 'contractDate'>): string {
  return `Спецификация №${ex.specNo}${ruDate(ex.specDate)} к договору №${shownContractNo(ex.contractNumber)}${ruDate(ex.contractDate)}`;
}

export function fullContractNo(no: string, date: string | null | undefined): string {
  const n = no.trim();
  if (/договор|контракт|шартнома|спецификац|сч[её]т/i.test(n)) return n;
  const d = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? ` от ${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}` : '';
  return `Договор №${n}${d}`;
}
