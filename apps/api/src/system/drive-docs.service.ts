import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config';
import { GoogleClient } from '../google/google-client.service';
import { PrismaService } from '../prisma/prisma.service';
import { DriveBackupService } from './drive-backup.service';

const KEY = 'driveDocs';
const ROOT = 'Procurement Finance — договоры';
const CLAIM_MS = 10 * 60_000;
interface DocsState { rootId?: string | null; owner?: string | null; folders?: Record<string, string> }

/**
 * Копии документов договоров в Google Drive: файл хранится на NAS (основной) и дублируется в папку приложения
 * «Procurement Finance — договоры / <Поставщик>» в Google Drive владельца (доступ drive.file — только к своим файлам).
 * Отправка — в фоне сразу после прикрепления и раз в несколько минут для того, что не ушло (нет сети, Google не подключён).
 * Удаление документа в приложении копию в Drive не трогает (архив).
 */
@Injectable()
export class DriveDocsService {
  private log = new Logger('DriveDocs');
  constructor(private prisma: PrismaService, private client: GoogleClient, private backup: DriveBackupService) {}

  static url(fileId: string) { return `https://drive.google.com/file/d/${fileId}/view`; }

  static folderUrl(id: string) { return `https://drive.google.com/drive/folders/${id}`; }

  /** Для страницы «Google Sheets»: где лежат копии договоров и сколько ещё не отправлено. */
  async overview() {
    const st = await this.state();
    const [sent, pending] = await Promise.all([
      this.prisma.contractDocument.count({ where: { deletedAt: null, driveFileId: { not: null } } }),
      this.prisma.contractDocument.count({ where: { deletedAt: null, driveFileId: null } }),
    ]);
    return { folderUrl: st.rootId ? DriveDocsService.folderUrl(st.rootId) : null, owner: st.owner ?? null, sent, pending };
  }

  /** Папки поставщиков в Google Drive (id поставщика → ссылка) и корневая папка — для мини-приложения Telegram. */
  async folders(): Promise<{ root: string | null; bySupplier: Map<string, string> }> {
    const st = await this.state();
    return { root: st.rootId ? DriveDocsService.folderUrl(st.rootId) : null, bySupplier: new Map(Object.entries(st.folders ?? {}).map(([k, v]) => [k, DriveDocsService.folderUrl(v)])) };
  }

  /** Подключён ли Google с доступом к Drive (то же подключение, что для резервных копий). */
  async connected() { return !!(await this.backup.credential()); }

  private async state(): Promise<DocsState> {
    return ((await this.prisma.appSetting.findUnique({ where: { key: KEY } }))?.value as DocsState | undefined) ?? {};
  }
  private async save(st: DocsState) {
    const value = st as unknown as Prisma.InputJsonValue;
    await this.prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  }

  private async api(token: string, path: string, init: RequestInit = {}, upload = false) {
    const base = loadConfig().google.driveBase;
    return fetch(`${base}/${upload ? 'upload/' : ''}drive/v3/${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(120_000) });
  }

  private async folder(token: string, id: string | null | undefined, name: string, parent?: string) {
    if (id) {
      const r = await this.api(token, `files/${id}?fields=id,trashed`);
      if (r.ok && !(await r.json()).trashed) return id;
    }
    const r = await this.api(token, 'files?fields=id', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', ...(parent ? { parents: [parent] } : {}) }) });
    if (!r.ok) throw new Error(`Google Drive: не удалось создать папку «${name}» (HTTP ${r.status})`);
    return (await r.json()).id as string;
  }

  /** Отправить в фоне (ошибки не мешают пользователю: повтор — при следующем проходе воркера). */
  push(docId: string) { void this.upload(docId).catch((e) => this.log.warn(`документ ${docId}: ${(e as Error).message}`)); }

  /** Отправить один документ. Захват строки не даёт двум процессам (сайт и воркер) отправить файл дважды. */
  async upload(docId: string): Promise<'ok' | 'skip' | 'fail'> {
    const cred = await this.backup.credential();
    if (!cred) return 'skip';
    const now = new Date();
    const claim = await this.prisma.contractDocument.updateMany({
      where: { id: docId, driveFileId: null, deletedAt: null, OR: [{ driveClaimAt: null }, { driveClaimAt: { lt: new Date(now.getTime() - CLAIM_MS) } }] },
      data: { driveClaimAt: now },
    });
    if (!claim.count) return 'skip';
    const doc = await this.prisma.contractDocument.findUnique({ where: { id: docId }, include: { contract: { select: { number: true, supplierId: true, supplier: { select: { name: true } } } } } });
    if (!doc) return 'skip';
    try {
      const token = await this.client.accessToken(cred.refreshTokenEnc);
      const st = await this.state();
      const rootId = await this.folder(token, st.owner === cred.email ? st.rootId : null, ROOT);
      const folders = st.owner === cred.email && rootId === st.rootId ? { ...(st.folders ?? {}) } : {};
      const supId = doc.contract.supplierId;
      folders[supId] = await this.folder(token, folders[supId], doc.contract.supplier.name.slice(0, 200), rootId);
      await this.save({ rootId, owner: cred.email, folders });

      const name = `${doc.contract.number ? `№${doc.contract.number.replace(/\s+/g, ' ').slice(0, 60)} — ` : ''}${doc.filename}`;
      const boundary = `pf${randomBytes(12).toString('hex')}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folders[supId]], mimeType: doc.mime })}\r\n--${boundary}\r\nContent-Type: ${doc.mime}\r\n\r\n`),
        await readFile(doc.path),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const r = await this.api(token, 'files?uploadType=multipart&fields=id,size', { method: 'POST', headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body }, true);
      if (!r.ok) throw new Error(`Google Drive: загрузка не удалась (HTTP ${r.status})`);
      const j = (await r.json()) as { id: string; size?: string };
      if (j.size !== undefined && Number(j.size) !== doc.size) throw new Error(`Google Drive: размер не совпал (${j.size} ≠ ${doc.size})`);
      await this.prisma.contractDocument.update({ where: { id: doc.id }, data: { driveFileId: j.id, driveAt: new Date(), driveError: null } });
      return 'ok';
    } catch (e) {
      // driveClaimAt остаётся: повтор не раньше чем через 10 минут
      await this.prisma.contractDocument.update({ where: { id: doc.id }, data: { driveError: (e as Error).message.slice(0, 300) } }).catch(() => undefined);
      this.log.warn(`«${doc.filename}»: ${(e as Error).message}`);
      return 'fail';
    }
  }

  /** Проход воркера: отправить документы, у которых ещё нет копии в Drive (старые тоже — по 20 за раз). */
  async sweep(limit = 20) {
    if (!(await this.connected())) return { ok: 0, fail: 0 };
    const docs = await this.prisma.contractDocument.findMany({
      where: { driveFileId: null, deletedAt: null, OR: [{ driveClaimAt: null }, { driveClaimAt: { lt: new Date(Date.now() - CLAIM_MS) } }] },
      orderBy: { createdAt: 'desc' }, take: limit, select: { id: true },
    });
    let ok = 0, fail = 0;
    for (const d of docs) { const r = await this.upload(d.id); if (r === 'ok') ok++; else if (r === 'fail') fail++; }
    return { ok, fail };
  }
}
