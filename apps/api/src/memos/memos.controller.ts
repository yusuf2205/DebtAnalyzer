import { requestCoverage } from '../common/request-coverage';
import { AmendmentsService } from '../contracts/amendments.service';
import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Res, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { readFile } from 'node:fs/promises';
import type { Response } from 'express';
import { randomInt } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { supplierMatchKey, swapLayout } from '@pf/shared';
import { sendXlsx } from '../common/xlsx';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, Public, RequirePermission } from '../auth/decorators';
import { assertContractVisible, scoped, seesAllContracts } from '../common/contract-scope';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { DocBotService } from './doc-bot.service';
import type { Extracted } from './contract-extract';
import { contractNoKeys, normContractNo, shownContractNo, STAGES, type Stage } from './memo-format';
import { CONTRACT_FILE_KINDS, MemosService, TemplateSchema } from './memos.service';
import { ApprovalSettingsSchema, MemoApprovalService } from './memo-approval.service';

const pdfHeaders = (res: Response, filename: string, inline: boolean) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="memo.pdf"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
};

/**
 * Служебные записки на оплату. Создание — из приложения (выбор договора) или из Telegram-бота документов.
 * Печатная форма открывается по ссылке с длинным случайным токеном без входа — чтобы распечатать с любого устройства.
 */
@Controller('memos')
export class MemosController {
  constructor(private prisma: PrismaService, private memos: MemosService, private bot: DocBotService, private audit: AuditService, private amendments: AmendmentsService, private approval: MemoApprovalService) {}

  @Get()
  @RequirePermission('payments.view')
  async list(@CurrentUser() u: AuthUser, @Query() raw: Record<string, string>) {
    const q = parse(z.object({ contractId: z.string().uuid().optional(), q: z.string().trim().max(100).optional(), limit: z.coerce.number().int().min(1).max(1000).default(300) }), raw);
    const cSel = { select: { id: true, number: true, supplier: { select: { id: true, name: true } } } } as const;
    // Поиск (быстрый поиск в шапке): номер записки, номер договора или поставщик — в том числе в другой раскладке
    const terms = q.q && q.q.length >= 2 ? [...new Set([q.q, swapLayout(q.q)])] : [];
    const text: Prisma.PaymentMemoWhereInput = terms.length ? { OR: terms.flatMap((t): Prisma.PaymentMemoWhereInput[] => [
      { number: { contains: t, mode: 'insensitive' } }, { contract: { number: { contains: t, mode: 'insensitive' } } }, { contract: { supplier: { name: { contains: t, mode: 'insensitive' } } } },
      { lines: { some: { contract: { OR: [{ number: { contains: t, mode: 'insensitive' } }, { supplier: { name: { contains: t, mode: 'insensitive' } } }] } } } },
    ]) } : {};
    // Записки, которые ждут моей подписи, видны согласующему, даже если договоры не его
    const waiting = await this.approval.waitingFor(u.id);
    const waitingIds = waiting.map((w) => w.memoId);
    const items = await this.prisma.paymentMemo.findMany({
      where: { AND: [q.contractId ? { OR: [{ contractId: q.contractId }, { lines: { some: { contractId: q.contractId } } }] } : {}, text, seesAllContracts(u) ? {} : { OR: [{ contract: scoped(u) }, { id: { in: waitingIds } }] }] }, orderBy: { createdAt: 'desc' }, take: q.limit,
      include: { contract: cSel, lines: { orderBy: { position: 'asc' }, include: { contract: cSel } } },
    });
    const reqIds = items.flatMap((m) => [m.requestId, ...m.lines.map((l) => l.requestId)]).filter(Boolean) as string[];
    const reqs = new Map((await this.prisma.paymentRequest.findMany({ where: { id: { in: reqIds } }, select: { id: true, status: true } })).map((r) => [r.id, r.status]));
    const cover = await requestCoverage(this.prisma, items.flatMap((m) => [m.contractId, ...m.lines.map((l) => l.contractId)]));
    const pay = (id: string | null) => (id ? cover.get(id) ?? null : null);
    const chains = await this.approval.view(items.map((m) => m.id));
    const canDirect = u.permissions.includes('payments.approve');
    return {
      waiting: waitingIds.length,
      items: items.map((m) => ({
        id: m.id, number: m.number, memoDate: m.memoDate.toISOString().slice(0, 10), contract: { id: m.contract.id, number: m.contract.number }, supplier: m.contract.supplier,
        amount: m.amount.toFixed(2), currency: m.currency, percent: m.percent.toString(), stage: m.stage, stageLabel: STAGES[m.stage as Stage] ?? m.stage, note: m.note,
        responsible: m.responsible, source: m.source, status: m.status, requestId: m.requestId, requestStatus: m.requestId ? reqs.get(m.requestId) ?? null : null, pay: pay(m.requestId),
        createdAt: m.createdAt, viewUrl: this.memos.publicUrl(m.viewToken), mine: m.createdById === u.id,
        approvals: chains.get(m.id) ?? [],
        // Моя очередь решать: шаг цепочки ждёт меня, или цепочки нет и я могу согласовывать платежи (заявка ждёт решения)
        myTurn: m.status === 'ACTIVE' && (waitingIds.includes(m.id) || (!chains.get(m.id)?.length && canDirect && (m.createdById !== u.id || u.role === 'SUPER_ADMIN') && [m.requestId, ...m.lines.map((l) => l.requestId)].some((id) => id && reqs.get(id) === 'REQUESTED'))),
        lines: m.lines.map((l) => ({
          position: l.position, contract: { id: l.contract.id, number: l.contract.number }, supplier: l.contract.supplier, amount: l.amount.toFixed(2), currency: l.currency,
          note: l.note, requestStatus: l.requestId ? reqs.get(l.requestId) ?? null : null, pay: pay(l.requestId),
        })),
      })),
    };
  }

  /**
   * Выгрузка записок за период (по дате записки): Excel — строка на каждый договор записки (номер, поставщик, сумма,
   * заявка, сколько оплачено); PDF — все записки одним файлом, по одному экземпляру. Только записки, которые пользователь видит.
   */
  @Get('export')
  @RequirePermission('payments.view')
  async export(@Query() raw: Record<string, string>, @Res() res: Response, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Дата в формате ГГГГ-ММ-ДД').refine((x) => !Number.isNaN(Date.parse(x)), 'Некорректная дата');
    const q = parse(z.object({ from: day, to: day, status: z.enum(['ALL', 'ACTIVE', 'CANCELLED']).default('ALL'), format: z.enum(['xlsx', 'pdf']).default('xlsx') })
      .refine((x) => x.from <= x.to, 'Дата «с» позже даты «по»'), raw);
    const where: Prisma.PaymentMemoWhereInput = { memoDate: { gte: new Date(q.from), lte: new Date(q.to) }, ...(q.status !== 'ALL' ? { status: q.status } : {}), contract: scoped(u) };
    const max = q.format === 'pdf' ? 300 : 5000;
    const n = await this.prisma.paymentMemo.count({ where });
    if (!n) throw new BadRequestException('За этот период записок нет');
    if (n > max) throw new BadRequestException(`За период ${n} записок — это больше ${max}. Выберите период короче.`);
    const period = `${q.from.split('-').reverse().join('.')}–${q.to.split('-').reverse().join('.')}`;
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'export.memos', entity: 'PaymentMemo', meta: { ...q, rows: n }, ip });
    if (q.format === 'pdf') {
      const ids = (await this.prisma.paymentMemo.findMany({ where, orderBy: [{ memoDate: 'asc' }, { createdAt: 'asc' }], select: { id: true } })).map((m) => m.id);
      const buf = await this.memos.archivePdf(ids, `Служебные записки ${period}`);
      pdfHeaders(res, `Служебные записки ${period}.pdf`, false);
      res.end(buf);
      return;
    }
    const cSel = { select: { number: true, contractDate: true, project: true, supplier: { select: { name: true, taxId: true } } } } as const;
    const memos = await this.prisma.paymentMemo.findMany({ where, orderBy: [{ memoDate: 'asc' }, { createdAt: 'asc' }], include: { contract: cSel, lines: { orderBy: { position: 'asc' }, include: { contract: cSel } } } });
    const parts = memos.flatMap((m) => [
      { m, position: 1, contractId: m.contractId, contract: m.contract, amount: m.amount, currency: m.currency, percent: m.percent, stage: m.stage, note: m.note, orderNo: m.orderNo, requestId: m.requestId },
      ...m.lines.map((l) => ({ m, position: l.position, contractId: l.contractId, contract: l.contract, amount: l.amount, currency: l.currency, percent: l.percent, stage: l.stage, note: l.note, orderNo: l.orderNo, requestId: l.requestId })),
    ]);
    const reqs = new Map((await this.prisma.paymentRequest.findMany({ where: { id: { in: parts.map((p) => p.requestId).filter(Boolean) as string[] } }, select: { id: true, status: true } })).map((r) => [r.id, r.status]));
    const cover = await requestCoverage(this.prisma, parts.map((p) => p.contractId));
    const authors = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(memos.map((m) => m.createdById))] } }, select: { id: true, name: true } })).map((x) => [x.id, x.name]));
    const REQ: Record<string, string> = { REQUESTED: 'ждёт согласования', APPROVED: 'согласована', REJECTED: 'отклонена', PAID: 'оплачена', CANCELLED: 'отменена' };
    const rows = parts.map((p) => {
      const st = p.requestId ? reqs.get(p.requestId) : undefined;
      return {
        number: p.m.number, date: p.m.memoDate, memoStatus: p.m.status === 'CANCELLED' ? 'отменена' : 'действует', position: p.position,
        supplier: p.contract.supplier.name, inn: p.contract.supplier.taxId ?? '', contract: shownContractNo(p.contract.number), contractDate: p.contract.contractDate, orderNo: p.orderNo ?? p.contract.project ?? '',
        amount: p.amount.toFixed(2), currency: p.currency, percent: Number(p.percent), stage: STAGES[p.stage as Stage] ?? p.stage, note: p.note,
        request: st ? REQ[st] ?? st : '—', paid: p.requestId ? (st === 'PAID' ? p.amount.toFixed(2) : cover.get(p.requestId)?.paid ?? '0.00') : null,
        responsible: p.m.responsible.replace(/\n/g, ', '), author: authors.get(p.m.createdById) ?? '', source: p.m.source === 'BOT' ? 'Telegram' : 'сайт',
      };
    });
    const totals = new Map<string, number>();
    for (const r of rows) if (r.memoStatus === 'действует') totals.set(r.currency, (totals.get(r.currency) ?? 0) + Number(r.amount));
    await sendXlsx(res, `Служебные записки ${period}.xlsx`, 'Служебные записки', [
      { header: 'Записка', key: 'number', width: 14 }, { header: 'Дата', key: 'date', width: 11, type: 'date' }, { header: 'Статус записки', key: 'memoStatus', width: 13 }, { header: 'Строка', key: 'position', width: 7, type: 'int' },
      { header: 'Поставщик', key: 'supplier', width: 34 }, { header: 'ИНН', key: 'inn', width: 12 }, { header: 'Договор', key: 'contract', width: 18 }, { header: 'Дата договора', key: 'contractDate', width: 12, type: 'date' },
      { header: '№ заказа / проект', key: 'orderNo', width: 18 }, { header: 'Сумма', key: 'amount', width: 16, type: 'money' }, { header: 'Валюта', key: 'currency', width: 8 }, { header: '%', key: 'percent', width: 7 },
      { header: 'Этап', key: 'stage', width: 13 }, { header: 'Примечание', key: 'note', width: 30 }, { header: 'Заявка', key: 'request', width: 17 }, { header: 'Оплачено', key: 'paid', width: 16, type: 'money' },
      { header: 'Ответственный', key: 'responsible', width: 26 }, { header: 'Создал', key: 'author', width: 20 }, { header: 'Источник', key: 'source', width: 10 },
    ], rows, [...totals].map(([currency, sum]) => ({ number: 'Итого (действующие)', amount: sum.toFixed(2), currency })));
  }

  /** Расчёт для формы: сколько оплачено, остаток, график и варианты суммы. */
  @Get('suggest')
  @RequirePermission('payments.create')
  async suggest(@Query() raw: Record<string, string>, @CurrentUser() u: AuthUser) {
    const { contractId } = parse(z.object({ contractId: z.string().uuid() }), raw);
    await assertContractVisible(this.prisma, u, contractId);
    const s = await this.memos.contractState(contractId);
    const c = s.contract;
    return {
      contract: { id: c.id, number: c.number, contractDate: c.contractDate?.toISOString().slice(0, 10) ?? null, currency: c.currency, project: c.project, status: c.status, supplier: c.supplier },
      pending: s.pending, ...s.suggestion,
      // Прикреплённые файлы, из которых можно прочитать график оплаты
      documents: (await this.prisma.contractDocument.findMany({ where: { contractId, deletedAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true, filename: true } }))
        .filter((d) => CONTRACT_FILE_KINDS[d.filename.split('.').pop()?.toLowerCase() ?? '']),
    };
  }

  /**
   * Файл договора → данные для записки. Файл читается (номер, поставщик, сумма, график), договор ищется в реестре,
   * и файл прикрепляется к «Документам» именно этого договора. Если договор указан (contractId) — к нему.
   * Если договор не найден однозначно — файл ждёт выбора (token → POST /memos/attach-file).
   */
  @Post('read-file')
  @RequirePermission('payments.create')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024, files: 1 } }))
  async readContractFile(@CurrentUser() u: AuthUser, @UploadedFile() file: Express.Multer.File, @Body() body: unknown, @ClientIp() ip: string | null) {
    if (!file) throw new BadRequestException('Файл не передан');
    // mode=upload — страница «Загрузить договор»: ничего не прикрепляем сами, пользователь проверяет данные и решает
    const { contractId, mode } = parse(z.object({ contractId: z.string().uuid().optional(), mode: z.enum(['memo', 'upload']).optional() }), body ?? {});
    const name = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const r = await this.memos.readContractFile(file.buffer, name);
    const ex = r.data;
    const common = { extracted: ex, method: r.method, warning: r.warning ?? null };
    await assertContractVisible(this.prisma, u, contractId);
    let target: string | null = contractId ?? null;
    let candidates: Awaited<ReturnType<MemosService['findContracts']>> = [];
    let hidden = 0;
    if (!target) {
      const m = await this.memos.matchFileFor({ number: ex.contractNumber, inn: ex.supplierInn, inns: ex.supplierInns, supplierName: ex.supplierName, specNo: ex.specNo, specDate: ex.specDate, date: ex.contractDate }, u);
      candidates = m.hits; hidden = m.hidden;
      if (candidates.length === 1 && candidates[0]!.sure && mode !== 'upload') target = candidates[0]!.id;
    }
    if (target) return { ...common, ...(await this.attach(u, target, r.file, ex, ip)), token: null, candidates: [] };
    return {
      ...common, contract: null, documentId: null, mismatch: [],
      token: this.memos.stashFile({ file: r.file, extracted: ex, userId: u.id }),
      candidates: candidates.map((c) => ({ id: c.id, number: c.number, supplier: c.supplier.name, currency: c.currency, amount: c.amount.toFixed(2), sure: c.sure })),
      // Договор с таким номером уже есть, но заведён другим сотрудником — не предлагаем завести дубль
      takenByOther: hidden > 0 && !candidates.length,
      // Повторная загрузка: тот же файл уже прикреплён к договору или есть договор с тем же номером у того же поставщика
      duplicate: await this.memos.findDuplicate(ex, r.file.sha256, u),
      // доп. соглашение — не новый договор: его добавляют к найденному договору
      canCreate: u.permissions.includes('contracts.manage') && !ex.amendmentNo && !(hidden > 0 && !candidates.length) && !!(ex.contractNumber && ex.supplierName && ex.amount && ex.currency),
      ...(mode === 'upload' ? { executor: await this.memos.executorChoices(u.id).then((x) => ({ current: x.remembered, choices: x.list })) } : {}),
    };
  }

  /** Прикрепить отложенный файл к выбранному договору или создать договор по данным файла. */
  @Post('attach-file')
  @RequirePermission('payments.create')
  async attachFile(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Дата — в формате ГГГГ-ММ-ДД').nullable().optional();
    const txt = (n: number) => z.string().trim().max(n).transform((v) => v || null).nullable().optional();
    const d = parse(z.object({
      token: z.string().min(10).max(64), contractId: z.string().uuid().optional(), create: z.literal(true).optional(),
      // Правки данных файла перед созданием договора (страница «Загрузить договор»)
      fields: z.object({
        contractNumber: txt(100), contractDate: iso, specNo: txt(50), specDate: iso, supplierName: txt(300),
        supplierInn: z.string().trim().regex(/^(\d{9}|\d{14})?$/, 'ИНН — 9 цифр (ПИНФЛ — 14)').transform((v) => v || null).nullable().optional(),
        amount: z.string().trim().regex(/^\d{1,18}(\.\d{1,2})?$/, 'Сумма — число, до двух знаков после точки').nullable().optional(),
        currency: z.enum(['UZS', 'USD', 'EUR', 'RUB']).nullable().optional(), orderNo: txt(300), goods: txt(500),
      }).strict().optional(),
      executor: z.string().trim().max(100).optional(),
      // Пользователь видел предупреждение о дубле и всё равно создаёт отдельный договор
      confirmDuplicate: z.boolean().optional(),
      // Файл — доп. соглашение к выбранному договору: новая сумма (или изменение) вступает в силу сразу
      amendment: z.object({
        number: txt(100), date: iso,
        amount: z.string().trim().regex(/^\d{1,18}(\.\d{1,2})?$/, 'Новая сумма — число, до двух знаков после точки').nullable().optional(),
        delta: z.string().trim().regex(/^[+-]?\d{1,18}(\.\d{1,2})?$/, 'Изменение суммы — число со знаком').nullable().optional(),
        confirmOverpaid: z.boolean().optional(),
      }).strict().optional(),
    }).strict()
      .refine((x) => !x.amendment || !!x.contractId, 'Доп. соглашение добавляется к выбранному договору')
      .refine((x) => !!x.contractId !== !!x.create, 'Выберите договор или создание нового'), body);
    if (d.create && !u.permissions.includes('contracts.manage')) throw new ForbiddenException('Нет права создавать договоры');
    if (d.amendment) {
      // проверка до того, как файл взят из ожидания: при ошибке (сумма, переплата) можно исправить и повторить
      if (!u.permissions.includes('contracts.manage')) throw new ForbiddenException('Нет права менять сумму договора');
      await assertContractVisible(this.prisma, u, d.contractId);
      await this.amendments.validate(d.contractId!, d.amendment);
    }
    const p = this.memos.takeFile(d.token, u.id);
    if (d.fields) {
      const f = Object.fromEntries(Object.entries(d.fields).filter(([, v]) => v !== undefined));
      p.extracted = { ...p.extracted, ...f };
      if (f.supplierInn !== undefined) p.extracted.supplierInns = f.supplierInn ? [f.supplierInn as string] : [];
    }
    if (d.create && (await this.memos.matchFileFor({ number: p.extracted.contractNumber, inn: p.extracted.supplierInn, inns: p.extracted.supplierInns, supplierName: p.extracted.supplierName, specNo: p.extracted.specNo, specDate: p.extracted.specDate, date: p.extracted.contractDate }, u)).hidden) {
      throw new ConflictException('Такой договор уже есть в реестре и закреплён за другим сотрудником — обратитесь к администратору');
    }
    if (d.create && !d.confirmDuplicate) {
      const dup = await this.memos.findDuplicate(p.extracted, p.file.sha256, u);
      if (dup) {
        this.memos.restashFile(d.token, p);   // файл остаётся в ожидании: можно подтвердить и повторить
        throw new ConflictException({ code: 'DUPLICATE_CONTRACT', duplicate: dup, message: dup.reason === 'file'
          ? `Этот же файл уже загружен${dup.visible ? ` к договору ${dup.number ?? ''} (${dup.supplier})` : ' к договору другого сотрудника'}. Создать ещё один договор?`
          : `Договор ${dup.number ?? ''} (${dup.supplier}) уже есть в реестре. Создать ещё один, отдельный?` });
      }
    }
    const exec = d.executor?.trim() || null;
    if (d.create && exec) await this.memos.rememberExecutor(u.id, exec);
    const contractId = d.create ? (await this.memos.createContractFromExtract(p.extracted, u.id, u.email, null, exec)).id : d.contractId!;
    if (d.amendment) {
      const r = await this.attach(u, contractId, p.file, { ...p.extracted, paymentTerms: [] }, ip);   // график соглашения заменяет прежний — через само соглашение
      const a = await this.amendments.add(contractId, { ...d.amendment, documentId: r.documentId, paymentTerms: p.extracted.paymentTerms?.length ? p.extracted.paymentTerms : null }, u, ip);
      return { ...r, mismatch: r.mismatch.filter((x) => !x.startsWith('В файле сумма')), amendment: a };
    }
    return this.attach(u, contractId, p.file, p.extracted, ip);
  }

  /** Прочитать уже прикреплённый к договору документ (например, чтобы взять из него график оплаты). */
  @Post('read-document')
  @RequirePermission('payments.create')
  async readDocument(@Body() body: unknown, @CurrentUser() u: AuthUser) {
    const { documentId } = parse(z.object({ documentId: z.string().uuid() }), body);
    const doc = await this.prisma.contractDocument.findFirst({ where: { id: documentId, deletedAt: null, contract: scoped(u) } });
    if (!doc) throw new NotFoundException('Документ не найден');
    if (!CONTRACT_FILE_KINDS[doc.filename.split('.').pop()?.toLowerCase() ?? '']) throw new BadRequestException('Этот файл не читается как договор (нужен PDF, Word или фото)');
    const r = await this.memos.readContractFile(await readFile(doc.path), doc.filename);
    await this.memos.attachDocument(doc.contractId, r.file, r.data, doc.uploadedById, '', 'web');   // тот же файл — дубль не создаётся, переносится только график
    return { extracted: r.data, method: r.method, warning: r.warning ?? null };
  }

  private async attach(u: AuthUser, contractId: string, file: Parameters<MemosService['attachDocument']>[1], ex: Extracted, ip: string | null) {
    const c = await this.prisma.contract.findFirst({ where: scoped(u, { id: contractId }), include: { supplier: { select: { name: true, taxId: true } } } });
    if (!c) throw new NotFoundException('Договор не найден');
    const doc = await this.memos.attachDocument(c.id, file, ex, u.id, u.email, 'web', ip);
    const mismatch: string[] = [];
    if (ex.contractNumber && c.number && !contractNoKeys(c.number).includes(normContractNo(ex.contractNumber))) mismatch.push(`В файле договор №${ex.contractNumber}, а выбран №${shownContractNo(c.number)}.`);
    const innOk = !!c.supplier.taxId && [ex.supplierInn, ...(ex.supplierInns ?? [])].includes(c.supplier.taxId);
    if (ex.supplierName && !innOk) {
      const a = supplierMatchKey(ex.supplierName), b = supplierMatchKey(c.supplier.name);
      if (a.length >= 4 && b.length >= 4 && !a.includes(b) && !b.includes(a)) mismatch.push(`В файле поставщик ${ex.supplierName}, в реестре ${c.supplier.name}.`);
    }
    if (ex.amount && !c.amount.equals(ex.amount)) mismatch.push(`В файле сумма ${ex.amount}, в реестре ${c.amount.toFixed(2)}.`);
    if (ex.currency && ex.currency !== c.currency) mismatch.push(`В файле валюта ${ex.currency}, в реестре ${c.currency}.`);
    return { contract: { id: c.id, number: c.number, supplier: c.supplier.name, currency: c.currency }, documentId: doc.id, mismatch };
  }

  @Post()
  @RequirePermission('payments.create')
  async create(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const d = parse(z.object({
      contractId: z.string().uuid(), option: z.enum(['term', 'rest']).optional(), custom: z.string().trim().min(1).max(50).optional(), orderNo: z.string().trim().max(100).optional(),
      documentId: z.string().uuid().optional(), appendTo: z.string().uuid().optional(),
    }).strict().refine((x) => !!x.option !== !!x.custom, 'Укажите вариант или свою сумму/процент'), body);
    await assertContractVisible(this.prisma, u, d.contractId);
    if (d.documentId && !(await this.prisma.contractDocument.findFirst({ where: { id: d.documentId, contractId: d.contractId, deletedAt: null }, select: { id: true } }))) throw new BadRequestException('Документ не относится к этому договору');
    const m = await this.memos.create({ contractId: d.contractId, choice: d.option ? { option: d.option } : { custom: d.custom! }, userId: u.id, userName: u.name, userEmail: u.email, source: 'WEB', orderNo: d.orderNo, documentId: d.documentId, ip, appendTo: d.appendTo });
    if (!m.addedLine) void this.approval.start(m.id);   // согласующим — в Telegram (в фоне)
    return { id: m.id, number: m.number, viewUrl: this.memos.publicUrl(m.viewToken), addedLine: m.addedLine };
  }

  @Post(':id/cancel')
  @RequirePermission('payments.create')
  @HttpCode(204)
  async cancel(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    await this.memos.cancel(id, u.id, u.email, ip);
  }

  @Delete(':id')
  @RequirePermission('memos.delete')
  @HttpCode(204)
  async remove(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    if (!(await this.prisma.paymentMemo.count({ where: { id, contract: scoped(u) } }))) throw new NotFoundException('Записка не найдена');
    await this.memos.remove(id, u.id, u.email, ip);
  }

  /** Проверка записки по QR-коду с бумажного бланка (страница /m/<код>): подлинность и статус. */
  @Get('verify/:code')
  @RequirePermission('payments.view')
  async verify(@CurrentUser() u: AuthUser, @Param('code') code: string) {
    if (!/^[^/]{1,120}\.[A-Za-z0-9_-]{4,20}$/.test(code)) return { found: false };
    const waiting = (await this.approval.waitingFor(u.id)).map((w) => w.memoId);
    return this.memos.verify(code, seesAllContracts(u) ? {} : { OR: [{ contract: scoped(u) }, { id: { in: waiting } }] });
  }

  /** Путь проверки (тот же, что в QR-коде на бланке). */
  @Get(':id/check')
  @RequirePermission('payments.view')
  async check(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    if (!(await this.prisma.paymentMemo.count({ where: { id, contract: scoped(u) } }))) throw new NotFoundException('Записка не найдена');
    return { path: await this.memos.checkPath(id) };
  }

  @Get(':id/pdf')
  @RequirePermission('payments.view')
  async pdf(@Param('id', ParseUUIDPipe) id: string, @Res({ passthrough: true }) res: Response, @CurrentUser() u: AuthUser) {
    if (!(await this.prisma.paymentMemo.count({ where: { id, contract: scoped(u) } }))) throw new NotFoundException('Записка не найдена');
    const { buf, filename } = await this.memos.pdf(id);
    pdfHeaders(res, filename, true);
    return new StreamableFile(buf);
  }

  /** Публичная ссылка «посмотреть и распечатать» (из Telegram): только по случайному токену, без входа. */
  @Public()
  @Get('p/:token')
  async publicPdf(@Param('token') token: string, @Res({ passthrough: true }) res: Response) {
    if (!/^[A-Za-z0-9_-]{32}$/.test(token)) throw new NotFoundException('Записка не найдена');
    const m = await this.prisma.paymentMemo.findUnique({ where: { viewToken: token }, select: { id: true } });
    if (!m) throw new NotFoundException('Записка не найдена');
    const { buf, filename } = await this.memos.pdf(m.id);
    pdfHeaders(res, filename, true);
    return new StreamableFile(buf);
  }

  /** Мои данные для записок: ФИО и телефон в «Ответственный», своя нумерация. */
  @Get('profile')
  @RequirePermission('payments.create')
  profile(@CurrentUser() u: AuthUser) { return this.memos.memoProfile(u.id); }

  @Put('profile')
  @RequirePermission('payments.create')
  setProfile(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    const d = parse(z.object({ name: z.string().max(100).optional(), phone: z.string().max(40).optional(), start: z.string().max(40).optional() }).strict(), body);
    return this.memos.setMemoProfile(u.id, d, u.email);
  }

  @Get('template')
  @RequirePermission('payments.view')
  template() { return this.memos.template(); }

  @Put('template')
  @RequirePermission('settings.manage')
  async saveTemplate(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const before = await this.memos.template();
    const t = parse(TemplateSchema, body);
    await this.memos.saveTemplate(t, u.id);
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'memo.template', entity: 'AppSetting', entityId: 'memoTemplate', before, after: t, ip });
    return t;
  }

  // ───────── Электронное согласование записок ─────────

  @Get('approval')
  @RequirePermission('payments.view')
  async approvalSettings(@CurrentUser() u: AuthUser) {
    const s = await this.approval.settings();
    const users = u.permissions.includes('settings.manage') ? await this.prisma.user.findMany({ where: { isActive: true }, select: { id: true, name: true, email: true, role: true }, orderBy: { name: 'asc' } }) : [];
    return { ...s, users };
  }

  @Put('approval')
  @RequirePermission('settings.manage')
  saveApproval(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.approval.saveSettings(parse(ApprovalSettingsSchema, body), u, ip);
  }

  @Post(':id/approve')
  @RequirePermission('payments.view')
  approve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    return this.approval.decide(id, u, 'approve', null, 'web', ip);
  }

  @Post(':id/reject')
  @RequirePermission('payments.view')
  reject(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { reason } = parse(z.object({ reason: z.string().trim().min(3, 'Укажите причину').max(500) }).strict(), body);
    return this.approval.decide(id, u, 'reject', reason, 'web', ip);
  }

  // ───────── Привязка Telegram (бот документов) ─────────

  @Get('telegram')
  @RequirePermission('payments.view')
  async telegram(@CurrentUser() u: AuthUser) {
    const links = await this.prisma.telegramLink.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'asc' } });
    const c = loadConfig();
    return {
      botConfigured: this.bot.configured(), aiConfigured: !!c.ANTHROPIC_API_KEY, botUsername: await this.bot.botUsername(),
      links: links.map((l) => ({ id: l.telegramUserId.toString(), username: l.username, createdAt: l.createdAt })),
      reminders: (await this.prisma.user.findUnique({ where: { id: u.id }, select: { botReminders: true } }))?.botReminders ?? false,
    };
  }

  /** Личные утренние напоминания в Telegram — включает и выключает сам сотрудник (то же, что /remind в боте). */
  @Put('telegram/reminders')
  @RequirePermission('payments.view')
  async reminders(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { enabled } = parse(z.object({ enabled: z.boolean() }).strict(), body);
    await this.prisma.user.update({ where: { id: u.id }, data: { botReminders: enabled } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'telegram.reminders', entity: 'User', entityId: u.id, after: { botReminders: enabled }, meta: { via: 'web' }, ip });
    return { reminders: enabled };
  }

  @Post('telegram/link')
  @RequirePermission('payments.create')
  async linkCode(@CurrentUser() u: AuthUser) {
    await this.prisma.botLinkCode.deleteMany({ where: { OR: [{ userId: u.id }, { expiresAt: { lt: new Date() } }] } });
    const code = Array.from({ length: 10 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[randomInt(32)]).join('');
    const expiresAt = new Date(Date.now() + 15 * 60_000);
    await this.prisma.botLinkCode.create({ data: { code, userId: u.id, expiresAt } });
    const name = await this.bot.botUsername();
    return { code, expiresAt, botUsername: name, deepLink: name ? `https://t.me/${name}?start=${code}` : null };
  }

  @Delete('telegram/:tgId')
  @RequirePermission('payments.view')
  @HttpCode(204)
  async unlink(@CurrentUser() u: AuthUser, @Param('tgId') tgId: string, @ClientIp() ip: string | null) {
    if (!/^\d{1,20}$/.test(tgId)) throw new NotFoundException();
    const r = await this.prisma.telegramLink.deleteMany({ where: { telegramUserId: BigInt(tgId), userId: u.id } });
    if (!r.count) throw new NotFoundException('Привязка не найдена');
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'telegram.unlink', entity: 'TelegramLink', entityId: tgId, ip });
  }
}
