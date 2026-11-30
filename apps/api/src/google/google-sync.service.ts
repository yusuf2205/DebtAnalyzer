import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, type GoogleMode } from '@prisma/client';
import { createHash } from 'node:crypto';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describeSheets, detectLayout, diffBatches, readXlsx, serializeSheets, type ParsedRow, type SheetData } from '@pf/shared/import';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/types';
import { loadConfig } from '../config';
import { ImportsService } from '../imports/imports.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { LiveSyncService } from '../sheetsync/live-sync.service';
import { SheetPushService } from '../sheetsync/sheet-push.service';
import { GoogleAccessError, GoogleClient, parseSpreadsheetUrl } from './google-client.service';

interface Acquired { mode: GoogleMode; credentialId: string | null; title: string | null; sheets: SheetData[]; bytes: Buffer; ext: 'xlsx' | 'gsheet.json' }
export interface SyncResult { status: 'CHANGES' | 'UNCHANGED'; batchId: string | null; changes: SyncSummary | null; applied?: boolean }
export interface SyncSummary {
  baselineBatchId: string | null; added: number; removed: number; changed: number; paidChanged: number; unchanged: number; blocked: number; importable: number;
  samples: { row: number; supplier: string | null; contract: string | null; fields: { field: string; from: string | null; to: string | null }[] }[];
}

const LOCK_MINUTES = 15;

/** JSON с отсортированными ключами — чтобы сравнение не зависело от порядка полей. */
const stable = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  : JSON.stringify(v ?? null);

@Injectable()
export class GoogleSyncService {
  private log = new Logger('GoogleSync');
  constructor(private prisma: PrismaService, private audit: AuditService, private client: GoogleClient, private imports: ImportsService, private live: LiveSyncService, private push: SheetPushService, private notify: NotificationsService) {}

  /** Получает таблицу. mode не задан — сначала пробуем публичный доступ, затем подключённый аккаунт пользователя. */
  private async acquire(spreadsheetId: string, o: { mode?: GoogleMode; credentialId?: string | null; userId?: string }): Promise<Acquired> {
    const viaOauth = async (credentialId: string): Promise<Acquired> => {
      const cred = await this.prisma.googleCredential.findUnique({ where: { id: credentialId } });
      if (!cred) throw new GoogleAccessError('Подключение Google-аккаунта удалено — подключите аккаунт заново.');
      const { title, sheets } = await this.client.fetchViaApi(spreadsheetId, await this.client.accessToken(cred.refreshTokenEnc));
      return { mode: 'OAUTH', credentialId, title, sheets, bytes: Buffer.from(serializeSheets(sheets)), ext: 'gsheet.json' };
    };
    const viaPublic = async (): Promise<Acquired> => {
      const bytes = await this.client.fetchPublicXlsx(spreadsheetId);
      return { mode: 'PUBLIC', credentialId: null, title: null, sheets: await readXlsx(bytes), bytes, ext: 'xlsx' };
    };
    if (o.mode === 'PUBLIC') return viaPublic();
    if (o.mode === 'OAUTH') return viaOauth(o.credentialId ?? '');
    try { return await viaPublic(); }
    catch (e) {
      if (!(e instanceof GoogleAccessError)) throw e;
      const cred = o.userId ? await this.prisma.googleCredential.findUnique({ where: { userId: o.userId } }) : null;
      if (cred) return viaOauth(cred.id);
      throw new GoogleAccessError(`${e.message}${loadConfig().google.oauthConfigured ? ' Нажмите «Подключить Google-аккаунт» на этой странице.' : ' Подключение аккаунта на сервере не настроено (см. docs/RUNBOOK.md).'}`);
    }
  }

  /** Шаг «вставили ссылку»: проверяем доступ и показываем листы. Ничего не сохраняется. */
  async inspect(url: string, userId: string) {
    const { id } = parseSpreadsheetUrl(url);
    const a = await this.acquire(id, { userId });
    const info = describeSheets(a.sheets).map((s) => ({ ...s, layoutDetected: !!detectLayout(a.sheets.find((x) => x.name === s.name)!) }));
    return { spreadsheetId: id, title: a.title, mode: a.mode, sheets: info, suggestedSheet: info.find((s) => !s.empty && !s.hidden && s.layoutDetected)?.name ?? null };
  }

  async createSource(input: { url: string; name?: string; sheetName: string; planYear: number; autoSync: boolean; intervalMinutes: number; liveSync?: boolean }, user: AuthUser, ip: string | null) {
    const { id } = parseSpreadsheetUrl(input.url);
    const a = await this.acquire(id, { userId: user.id });
    const sheet = a.sheets.find((s) => s.name === input.sheetName);
    if (!sheet || !detectLayout(sheet)) throw new UnprocessableEntityException(`На листе «${input.sheetName}» не найдена строка заголовков реестра`);
    const src = await this.prisma.googleSource.create({
      data: {
        name: (input.name || a.title || 'Google Sheets').slice(0, 200), url: `https://docs.google.com/spreadsheets/d/${id}`, spreadsheetId: id, mode: a.mode, credentialId: a.credentialId,
        sheetName: input.sheetName, planYear: input.planYear, autoSync: input.autoSync || !!input.liveSync, liveSync: !!input.liveSync, intervalMinutes: input.intervalMinutes, createdById: user.id,
        nextSyncAt: (input.autoSync || input.liveSync) ? new Date(Date.now() + input.intervalMinutes * 60_000) : null,
      },
    });
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'google.source_create', entity: 'GoogleSource', entityId: src.id, after: { ...src }, ip });
    return src;
  }

  /** Одна синхронизация: скачать -> проанализировать -> сравнить с последним сохранённым импортом. Данные НЕ записываются в договоры. */
  async sync(sourceId: string, actor: { id: string; email: string } | null, ip: string | null = null, opts: { force?: boolean } = {}): Promise<SyncResult> {
    const claimed = await this.prisma.googleSource.updateMany({
      where: { id: sourceId, OR: [{ syncStartedAt: null }, { syncStartedAt: { lt: new Date(Date.now() - LOCK_MINUTES * 60_000) } }] },
      data: { syncStartedAt: new Date() },
    });
    if (claimed.count !== 1) {
      if (!(await this.prisma.googleSource.findUnique({ where: { id: sourceId }, select: { id: true } }))) throw new NotFoundException('Источник не найден');
      throw new ConflictException('Синхронизация уже выполняется');
    }
    const src = await this.prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } });
    const who = actor ?? { id: src.createdById, email: 'google-sync (авто)' };
    const next = () => (src.autoSync ? new Date(Date.now() + src.intervalMinutes * 60_000) : null);
    let batchId: string | null = null;
    try {
      const a = await this.acquire(src.spreadsheetId, { mode: src.mode, credentialId: src.credentialId });
      const sha = createHash('sha256').update(a.bytes).digest('hex');
      // «Приложение → таблица»: после входящей части приводим таблицу в соответствие с правками приложения (только при живой синхронизации)
      const pushNow = async (skip?: Set<string>) => { if (src.writeBack && src.liveSync) await this.push.push(src, a.sheets, who, ip, { force: opts.force, skip }); };

      // Тот же файл, что и в прошлый раз — ничего не анализируем и не трогаем ожидающие изменения.
      if (src.lastSha === sha && src.lastStatus !== 'ERROR') {
        await pushNow();
        await this.prisma.googleSource.update({ where: { id: src.id }, data: { lastSyncAt: new Date(), nextSyncAt: next(), syncStartedAt: null } });
        return { status: 'UNCHANGED', batchId: null, changes: null };
      }

      const dir = join(loadConfig().UPLOAD_DIR, 'gsheets');
      await mkdir(dir, { recursive: true });
      const filePath = join(dir, `${sha}.${a.ext}`);
      await writeFile(filePath, a.bytes);
      const batch = await this.prisma.importBatch.create({ data: { filename: `${src.name} (Google Sheets)`, fileSha256: sha, filePath, sourceId: src.id, createdById: src.createdById, sheets: describeSheets(a.sheets) as unknown as Prisma.InputJsonValue } });
      batchId = batch.id;
      await this.imports.analyze(batch.id, { sheetName: src.sheetName, planYear: src.planYear }, who as AuthUser, ip);

      const newRows = (await this.prisma.importRow.findMany({ where: { batchId: batch.id } })).map((r) => r.data as unknown as ParsedRow);
      const base = await this.prisma.importBatch.findFirst({ where: { status: 'COMMITTED', sheetName: src.sheetName }, orderBy: { committedAt: 'desc' } });
      const summary = await this.summarize(base?.id ?? null, newRows);
      const firstSync = !src.lastBatchId && !src.lastSyncAt;
      const nothing = !!base && !summary.added && !summary.removed && !summary.changed;

      // Живая синхронизация: изменения применяются сами, если есть база — подтверждённый импорт этого источника или загруженный файл того же листа (первый импорт остаётся за человеком)
      const liveBase = src.liveSync ? await this.live.findBase(src, batch.id) : null;

      // В живом режиме новая версия таблицы сохраняется как база и тогда, когда деньги не менялись: иначе правки, не влияющие на суммы
      // (колонка «Долг», формулы), не были бы видны в «Качестве данных», а следующее слияние сравнивало бы с устаревшей версией.
      // Но если строки (включая замечания и «Долг») совпадают с базой полностью — сохранять нечего: экспорт Google
      // отдаёт новый файл (другой sha) и без правок, и тогда каждая минута плодила бы копию реестра.
      const sameAsBase = !!liveBase && liveBase.sourceId === src.id && nothing && (await this.sameRows(liveBase.id, batch.id));
      if (nothing && !firstSync && (!liveBase || sameAsBase)) {
        // Файл изменился (метаданные, форматирование), а данные — нет: черновик не нужен.
        await this.prisma.importBatch.delete({ where: { id: batch.id } });
        batchId = null;
        await pushNow();
        await this.prisma.googleSource.update({ where: { id: src.id }, data: { lastSyncAt: new Date(), nextSyncAt: next(), lastStatus: 'UNCHANGED', lastError: null, lastSha: sha, lastChanges: summary as unknown as Prisma.InputJsonValue, syncStartedAt: null } });
        return { status: 'UNCHANGED', batchId: null, changes: summary };
      }

      if (src.liveSync && liveBase) {
        const t0 = new Date();
        const rep = await this.live.apply(src, batch.id, who, ip);
        // деньги из таблицы — сразу в Telegram/почту (если включено в «Уведомлениях»); ошибка отправки синхронизацию не ломает
        if (rep.events) {
          const money = await this.prisma.sheetChange.findMany({ where: { sourceId: src.id, at: { gte: t0 }, OR: [{ kind: { in: ['PAID', 'ROW_ADDED', 'ROW_REMOVED'] } }, { kind: 'FIELD', field: { in: ['Сумма договора', 'Валюта'] } }] }, orderBy: { id: 'asc' }, take: 100 });
          await this.notify.sheetMoneyChanged(src.name, money.map((m) => ({ supplier: m.supplierName, contractNo: m.contractNo, field: m.field, from: m.fromValue, to: m.toValue, kind: m.kind, note: m.note }))).catch((e) => this.log.warn(`Уведомление: ${(e as Error).message}`));
        }
        await pushNow(new Set(rep.skipPush));
        await this.prisma.importBatch.deleteMany({ where: { sourceId: src.id, status: 'ANALYZED', id: { not: batch.id } } });
        const quiet = nothing && !rep.events;
        await this.prisma.googleSource.update({ where: { id: src.id }, data: { lastSyncAt: new Date(), nextSyncAt: next(), lastStatus: quiet ? 'UNCHANGED' : 'APPLIED', lastError: null, lastBatchId: batch.id, lastSha: sha, lastChanges: { ...summary, live: rep } as unknown as Prisma.InputJsonValue, syncStartedAt: null } });
        if (!quiet) await this.audit.log({ userId: who.id, userEmail: who.email, action: 'google.sync', entity: 'GoogleSource', entityId: src.id, meta: { batchId: batch.id, live: rep }, ip });
        await this.pruneLiveBatches(src.id);
        return quiet ? { status: 'UNCHANGED', batchId: batch.id, changes: summary, applied: true } : { status: 'CHANGES', batchId: batch.id, changes: summary, applied: true };
      }

      // Старые неподтверждённые черновики этого источника заменяются новым — на данные они не влияли.
      await this.prisma.importBatch.deleteMany({ where: { sourceId: src.id, status: 'ANALYZED', id: { not: batch.id } } });
      const fresh = await this.prisma.importBatch.findUniqueOrThrow({ where: { id: batch.id } });
      await this.prisma.importBatch.update({ where: { id: batch.id }, data: { extras: { ...(fresh.extras as object), sync: summary } as unknown as Prisma.InputJsonValue } });
      await this.prisma.googleSource.update({ where: { id: src.id }, data: { lastSyncAt: new Date(), nextSyncAt: next(), lastStatus: 'CHANGES', lastError: null, lastBatchId: batch.id, lastSha: sha, lastChanges: summary as unknown as Prisma.InputJsonValue, syncStartedAt: null } });
      await this.audit.log({ userId: who.id, userEmail: who.email, action: 'google.sync', entity: 'GoogleSource', entityId: src.id, meta: { batchId: batch.id, ...summary, samples: undefined }, ip });
      return { status: 'CHANGES', batchId: batch.id, changes: summary };
    } catch (e) {
      const message = (e as any)?.response?.message ?? (e as Error).message;
      this.log.warn(`Синхронизация ${src.id} не удалась: ${message}`);
      if (batchId) await this.prisma.importBatch.deleteMany({ where: { id: batchId } });
      await this.prisma.googleSource.update({ where: { id: src.id }, data: { lastSyncAt: new Date(), nextSyncAt: next(), lastStatus: 'ERROR', lastError: String(message).slice(0, 500), syncStartedAt: null } });
      await this.audit.log({ userId: who.id, userEmail: who.email, action: 'google.sync_failed', entity: 'GoogleSource', entityId: src.id, meta: { error: String(message).slice(0, 500) }, ip });
      throw e;
    } finally {
      await this.sweepFiles().catch((e) => this.log.warn(`Очистка файлов: ${(e as Error).message}`));
    }
  }

  /**
   * Живой режим сохраняет версию таблицы при каждом её изменении. Храним последние 5 версий источника; более старые удаляются,
   * кроме тех, из которых созданы договоры или на которые ссылаются задачи сверки (они нужны как история происхождения данных).
   */
  private async pruneLiveBatches(sourceId: string) {
    const old = await this.prisma.importBatch.findMany({ where: { sourceId, status: 'COMMITTED' }, orderBy: { committedAt: 'desc' }, skip: 5, select: { id: true } });
    if (!old.length) return;
    const ids = old.map((b) => b.id);
    const [byContract, byTask, bySource] = await Promise.all([
      this.prisma.contract.findMany({ where: { sourceBatchId: { in: ids } }, select: { sourceBatchId: true }, distinct: ['sourceBatchId'] }),
      this.prisma.reconciliationTask.findMany({ where: { batchId: { in: ids } }, select: { batchId: true }, distinct: ['batchId'] }),
      this.prisma.googleSource.findMany({ where: { lastBatchId: { in: ids } }, select: { lastBatchId: true } }),
    ]);
    const keep = new Set([...byContract.map((x) => x.sourceBatchId), ...byTask.map((x) => x.batchId), ...bySource.map((x) => x.lastBatchId)]);
    const drop = ids.filter((id) => !keep.has(id));
    if (drop.length) await this.prisma.importBatch.deleteMany({ where: { id: { in: drop } } });
  }

  /**
   * Скачанные файлы таблицы, на которые больше не ссылается ни одна версия реестра (версии удаляются: «без изменений», черновики,
   * старые живые версии), удаляем с диска — иначе каждая синхронизация оставляла бы файл. Не чаще раза в 10 минут;
   * свежие файлы (моложе 10 минут) не трогаем — их может прямо сейчас записывать другая синхронизация.
   */
  private sweptAt = 0;
  async sweepFiles(force = false) {
    if (!force && Date.now() - this.sweptAt < 10 * 60_000) return 0;
    this.sweptAt = Date.now();
    const dir = join(loadConfig().UPLOAD_DIR, 'gsheets');
    let names: string[];
    try { names = await readdir(dir); } catch { return 0; }
    // все пути без фильтра LIKE: в пути Windows «\» — спецсимвол шаблона; версий реестра немного
    const used = new Set((await this.prisma.importBatch.findMany({ select: { filePath: true }, distinct: ['filePath'] })).map((b) => resolve(b.filePath)));
    let n = 0;
    for (const name of names) {
      const p = join(dir, name);
      if (used.has(resolve(p))) continue;
      try { const st = await stat(p); if (!st.isFile() || Date.now() - st.mtimeMs < 10 * 60_000) continue; await unlink(p); n++; } catch { /* файл уже удалён */ }
    }
    if (n) this.log.log(`Удалено старых файлов таблицы: ${n}`);
    return n;
  }

  /** Строки двух версий совпадают полностью: номер строки, статус и всё разобранное содержимое (значения, замечания). */
  private async sameRows(aId: string, bId: string) {
    const load = async (id: string) => (await this.prisma.importRow.findMany({ where: { batchId: id }, orderBy: { rowNumber: 'asc' }, select: { rowNumber: true, status: true, data: true } }))
      .map((r) => `${r.rowNumber}|${r.status}|${stable(r.data)}`);
    const [a, b] = await Promise.all([load(aId), load(bId)]);
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }

  private async summarize(baseId: string | null, newRows: ParsedRow[]): Promise<SyncSummary> {
    const importable = newRows.filter((r) => r.status === 'OK' || r.status === 'WARNING');
    const blocked = newRows.filter((r) => r.status === 'BLOCKED').length;
    if (!baseId) return { baselineBatchId: null, added: importable.length, removed: 0, changed: 0, paidChanged: 0, unchanged: 0, blocked, importable: importable.length, samples: [] };
    const prev = (await this.prisma.importRow.findMany({ where: { batchId: baseId } })).map((r) => r.data as unknown as ParsedRow);
    const d = diffBatches(prev, newRows);
    return {
      baselineBatchId: baseId, added: d.added.length, removed: d.removed.length, changed: d.changed.length, unchanged: d.unchanged, blocked, importable: importable.length,
      paidChanged: d.changed.filter((c) => c.fields.some((f) => f.field === 'openingPaid')).length,
      samples: d.changed.slice(0, 20).map((c) => ({ row: c.after.rowNumber, supplier: c.after.supplierDisplay, contract: c.after.contractNoRaw, fields: c.fields })),
    };
  }

  /** Источники, которым пора синхронизироваться. Вызывается воркером. */
  async runDue(): Promise<{ ran: number; failed: number }> {
    const due = await this.prisma.googleSource.findMany({ where: { autoSync: true, nextSyncAt: { lte: new Date() } }, orderBy: { nextSyncAt: 'asc' }, take: 20 });
    let ran = 0, failed = 0;
    for (const s of due) {
      try { await this.sync(s.id, null); ran++; } catch (e) { if (e instanceof ConflictException) continue; failed++; }
    }
    return { ran, failed };
  }

  assertInterval(n: number, live = false) {
    const min = live ? 1 : 15; // при живой синхронизации опрос идёт раз в минуту — изменения из таблицы видны почти сразу
    if (n < min || n > 1440) throw new BadRequestException(live ? 'Интервал при живой синхронизации: от 1 минуты до 24 часов' : 'Интервал: от 15 минут до 24 часов');
  }
}
