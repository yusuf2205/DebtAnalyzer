import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { z } from 'zod';
import { dec, money, supplierExactKey, supplierMatchKey } from '@pf/shared';
import { todayIso } from '../analytics/analytics.service';
import { AuditService } from '../audit/audit.service';
import { contractDebt, netPaidMap } from '../common/metrics';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { storeBuffer } from '../common/documents';
import { extractContract, type Extracted, type ExtractResult, type FileKind } from './contract-extract';
import { contractNoKeys, DEFAULT_TEMPLATE, fmtAmount, fmtDateRu, memoNote, normContractNo, parseCustom, shortName, STAGES, suggest, type MemoTemplate, type PaymentTerm, type Stage, type Suggestion } from './memo-format';
import { renderMemoPdf } from './memo-pdf';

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
const contractInclude = { supplier: { select: { id: true, name: true, taxId: true } } } satisfies Prisma.ContractInclude;
type ContractFull = Prisma.ContractGetPayload<{ include: typeof contractInclude }>;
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
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  /** Сохраняет файл договора и читает из него номер, поставщика, сумму и график оплаты. */
  async readContractFile(buf: Buffer, name: string): Promise<ExtractResult & { file: StoredFile }> {
    const kind = CONTRACT_FILE_KINDS[name.split('.').pop()?.toLowerCase() ?? ''];
    if (!kind) throw new BadRequestException('Нужен файл договора: PDF, Word (.docx) или фото (JPG, PNG)');
    const cfg = loadConfig();
    const file = await storeBuffer(buf, name, cfg.UPLOAD_DIR);
    const ownInn = cfg.OWN_INN || (await this.template()).ownInn || null;
    return { file, ...(await extractContract(cfg, buf, kind, file.mime, ownInn)) };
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
    }
    if (ex?.paymentTerms?.length) await this.rememberTerms(contractId, ex.paymentTerms);
    if (ex?.goods?.trim()) await this.prisma.contract.updateMany({ where: { id: contractId, OR: [{ goods: null }, { goods: '' }] }, data: { goods: ex.goods.trim().slice(0, 500) } });
    return doc;
  }

  private pending = new Map<string, PendingFile>();
  stashFile(p: Omit<PendingFile, 'at'>) {
    const now = Date.now();
    for (const [k, v] of this.pending) if (now - v.at > PENDING_TTL_MS) { this.pending.delete(k); unlink(v.file.path).catch(() => undefined); }
    const token = randomBytes(18).toString('base64url');
    this.pending.set(token, { ...p, at: now });
    return token;
  }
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
      this.prisma.paymentMemo.count({ where: { contractId: c.id, status: 'ACTIVE' } }),
      this.prisma.paymentRequest.aggregate({ where: { contractId: c.id, status: { in: ['REQUESTED', 'APPROVED'] } }, _sum: { amount: true } }),
    ]);
    const pending = money(open._sum.amount?.toString() ?? '0');
    // Уже запрошенное считается «почти оплаченным»: предлагаем только то, что ещё не просили
    const s = suggest({ amount: c.amount.toString(), paid: dec(d.totalPaid.toString()).plus(pending), paymentEvents: events, memos, terms: (c.paymentTerms as PaymentTerm[] | null) ?? [] });
    return { contract: c, suggestion: { ...s, paid: money(d.totalPaid.toString()).toFixed(2) }, pending: pending.toFixed(2) };
  }

  /** Поиск договоров по номеру (и, если указан, по ИНН или названию поставщика). Только действующие. */
  async findContracts(q: { number?: string | null; inn?: string | null; inns?: string[]; supplierName?: string | null }) {
    const key = normContractNo(q.number);
    if (!key) return [];
    const all = await this.prisma.contract.findMany({ where: { status: 'ACTIVE', number: { not: null } }, include: contractInclude });
    const inns = new Set([q.inn, ...(q.inns ?? [])].filter(Boolean) as string[]);
    const nameKey = q.supplierName ? supplierMatchKey(q.supplierName) : '';
    // Поставщик из файла: true — тот же, false — другой, null — сравнить не с чем
    const sameSupplier = (c: (typeof all)[number]): boolean | null => {
      if (inns.size && c.supplier.taxId) return inns.has(c.supplier.taxId);
      if (nameKey.length >= 4) {
        const s = supplierMatchKey(c.supplier.name);
        return s.length >= 4 && (s.includes(nameKey) || nameKey.includes(s));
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
    return hits.slice(0, 8);
  }

  /** Находит или создаёт поставщика (по ИНН, затем по названию) и создаёт договор из данных файла. */
  async createContractFromExtract(ex: Extracted, userId: string, userEmail: string) {
    if (!ex.contractNumber || !ex.supplierName || !ex.amount || !ex.currency) throw new BadRequestException('Не хватает данных: нужны номер, поставщик, сумма и валюта договора');
    const amount = money(ex.amount);
    if (amount.lte(0)) throw new BadRequestException('Сумма договора должна быть больше нуля');
    let sup = ex.supplierInn ? await this.prisma.supplier.findFirst({ where: { taxId: ex.supplierInn, status: 'ACTIVE' } }) : null;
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
        supplierId: sup.id, number: ex.contractNumber, contractDate: ex.contractDate && /^\d{4}-\d{2}-\d{2}$/.test(ex.contractDate) ? new Date(ex.contractDate) : null,
        project: ex.orderNo, goods: ex.goods?.slice(0, 500) ?? null, amount: amount.toFixed(2), currency: ex.currency, openingPaid: '0',
        identityKey: `manual:${randomBytes(16).toString('hex')}`, paymentTerms: ex.paymentTerms.length ? (ex.paymentTerms as object[]) : undefined,
      },
    });
    await this.audit.log({ userId, userEmail, action: 'contract.create', entity: 'Contract', entityId: c.id, after: c, meta: { via: 'doc-bot' } });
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

  async create(p: { contractId: string; choice: MemoChoice; userId: string; userName: string; userEmail: string; source: 'WEB' | 'BOT'; orderNo?: string | null; documentId?: string | null; extracted?: object | null; ip?: string | null }) {
    const memo = await this.prisma.$transaction(async (tx) => {
      // Один создатель записок за раз: номер по порядку и проверка остатка без гонок
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('payment-memo'))`;
      const st = await this.contractState(p.contractId);
      if (st.contract.status !== 'ACTIVE') throw new BadRequestException('Договор в архиве');
      const ch = this.resolveChoice(st, p.choice);
      const amount = money(ch.amount);
      if (amount.lte(0)) throw new BadRequestException('Сумма должна быть больше нуля');
      if (amount.gt(st.suggestion.remaining)) throw new BadRequestException(`Сумма больше остатка по договору (${fmtAmount(st.suggestion.remaining)})`);
      const t = await this.template();
      const last = await tx.paymentMemo.aggregate({ _max: { seq: true } });
      const seq = Math.max((last._max.seq ?? 0) + 1, t.startNumber);
      const number = `${t.prefix}${seq}`;
      const today = todayIso();
      const note = memoNote(ch.percent, ch.stage);
      const req = await tx.paymentRequest.create({ data: { contractId: st.contract.id, amount: amount.toFixed(2), currency: st.contract.currency, dueDate: new Date(today), comment: `Служебная записка ${number}: ${note}`, createdById: p.userId } });
      return tx.paymentMemo.create({
        data: {
          seq, number, memoDate: new Date(today), contractId: st.contract.id, amount: amount.toFixed(2), currency: st.contract.currency, percent: ch.percent, stage: ch.stage, note,
          orderNo: (p.orderNo ?? st.contract.project)?.trim() || null, responsible: shortName(p.userName), createdById: p.userId, viewToken: randomBytes(24).toString('base64url'),
          requestId: req.id, documentId: p.documentId ?? null, source: p.source, extracted: (p.extracted ?? undefined) as object | undefined,
        },
      });
    }, { timeout: 20_000 });
    await this.audit.log({ userId: p.userId, userEmail: p.userEmail, action: 'memo.create', entity: 'PaymentMemo', entityId: memo.id, after: memo, meta: { source: p.source }, ip: p.ip ?? null });
    return memo;
  }

  async cancel(id: string, userId: string, userEmail: string, ip: string | null) {
    const m = await this.prisma.paymentMemo.findUnique({ where: { id } });
    if (!m) throw new NotFoundException('Записка не найдена');
    if (m.status !== 'ACTIVE') throw new BadRequestException('Записка уже отменена');
    await this.prisma.$transaction(async (tx) => {
      await tx.paymentMemo.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledById: userId } });
      if (m.requestId) await tx.paymentRequest.updateMany({ where: { id: m.requestId, status: { in: ['REQUESTED', 'APPROVED'] } }, data: { status: 'CANCELLED' } });
    });
    await this.audit.log({ userId, userEmail, action: 'memo.cancel', entity: 'PaymentMemo', entityId: id, before: m, ip });
  }

  async pdf(memoId: string) {
    const m = await this.prisma.paymentMemo.findUnique({ where: { id: memoId }, include: { contract: { include: contractInclude } } });
    if (!m) throw new NotFoundException('Записка не найдена');
    const c = m.contract;
    const date = c.contractDate ? ` от ${fmtDateRu(c.contractDate.toISOString().slice(0, 10))}.` : '';
    const buf = await renderMemoPdf({
      number: m.number, date: fmtDateRu(m.memoDate.toISOString().slice(0, 10)),
      contract: `ДОГ №${c.number ?? '—'}${date}`, supplier: `${c.supplier.name}${c.supplier.taxId ? ` ИНН:${c.supplier.taxId}` : ''}`,
      orderNo: m.orderNo ?? '', amount: fmtAmount(m.amount.toString()), amountTitle: AMOUNT_TITLE[m.currency] ?? `Сумма оплаты (${m.currency})`,
      note: m.note, responsible: m.responsible, cancelled: m.status === 'CANCELLED',
    }, await this.template());
    return { buf, filename: `${m.number}.pdf` };
  }

  publicUrl(token: string) {
    const base = loadConfig().APP_BASE_URL?.replace(/\/$/, '');
    return base ? `${base}/api/memos/p/${token}` : `/api/memos/p/${token}`;
  }

  stageLabel(s: string) { return STAGES[s as Stage] ?? s; }
}
