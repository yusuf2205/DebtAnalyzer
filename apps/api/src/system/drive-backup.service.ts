import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { loadConfig } from '../config';
import { GoogleClient, scopeCanDrive } from '../google/google-client.service';
import { PrismaService } from '../prisma/prisma.service';

const KEY = 'driveBackup';
const FOLDER = 'Procurement Finance — резервные копии';
export interface DriveState {
  enabled: boolean;
  keepDays: number;
  folderId?: string | null;
  folderOwner?: string | null;
  lastAt?: string | null;
  lastOk?: boolean | null;
  lastDetail?: string | null;
  /** Уже отправленные файлы: имя → id в Google Drive и время. */
  uploaded?: { name: string; id: string; at: string; size: number }[];
}
export const DRIVE_DEFAULT: DriveState = { enabled: false, keepDays: 60 };

/**
 * Копия вне NAS в Google Drive владельца (папка, созданная приложением; доступ drive.file — только к своим файлам).
 * Раз в сутки после резервного копирования отправляется самая свежая копия базы (и её контрольная сумма) и архив документов.
 * Если NAS сгорит или его украдут, данные останутся в Google Drive: восстановление — docs/RUNBOOK.md.
 */
@Injectable()
export class DriveBackupService {
  private log = new Logger('DriveBackup');
  constructor(private prisma: PrismaService, private client: GoogleClient) {}

  async state(): Promise<DriveState> {
    const v = (await this.prisma.appSetting.findUnique({ where: { key: KEY } }))?.value as Partial<DriveState> | undefined;
    return { ...DRIVE_DEFAULT, ...v };
  }
  async save(patch: Partial<DriveState>, userId?: string) {
    const value = { ...(await this.state()), ...patch } as unknown as Prisma.InputJsonValue;
    await this.prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value, updatedById: userId ?? null }, update: { value, ...(userId ? { updatedById: userId } : {}) } });
  }

  /** Подключение Google с правом на файлы приложения в Drive (любое: копии нужны одни на всю систему). */
  async credential() {
    const all = await this.prisma.googleCredential.findMany({ orderBy: { createdAt: 'desc' } });
    return all.find((c) => scopeCanDrive(c.scope)) ?? null;
  }

  private async api(token: string, path: string, init: RequestInit & { duplex?: 'half' } = {}, upload = false) {
    const base = loadConfig().google.driveBase;
    const res = await fetch(`${base}/${upload ? 'upload/' : ''}drive/v3/${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) }, signal: init.signal ?? AbortSignal.timeout(60_000) });
    return res;
  }

  private async ensureFolder(token: string, st: DriveState) {
    if (st.folderId) {
      const r = await this.api(token, `files/${st.folderId}?fields=id,trashed`);
      if (r.ok && !(await r.json()).trashed) return st.folderId;
    }
    const r = await this.api(token, 'files?fields=id', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }) });
    if (!r.ok) throw new Error(`Google Drive: не удалось создать папку (HTTP ${r.status})`);
    return (await r.json()).id as string;
  }

  /** Загрузка файла потоком (resumable upload): копии бывают сотни мегабайт. */
  private async uploadFile(token: string, folderId: string, path: string, name: string, size: number) {
    const init = await this.api(token, 'files?uploadType=resumable&fields=id', {
      method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'application/octet-stream', 'x-upload-content-length': String(size) },
      body: JSON.stringify({ name, parents: [folderId] }),
    }, true);
    const loc = init.headers.get('location');
    if (!init.ok || !loc) throw new Error(`Google Drive: загрузка не началась (HTTP ${init.status})`);
    const body = Readable.toWeb(createReadStream(path)) as unknown as ReadableStream;
    const put = await fetch(loc, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-length': String(size), 'content-type': 'application/octet-stream' }, body, duplex: 'half', signal: AbortSignal.timeout(60 * 60_000) } as RequestInit);
    if (!put.ok) throw new Error(`Google Drive: загрузка «${name}» не удалась (HTTP ${put.status})`);
    const j = await put.json();
    // проверка: размер в Drive совпадает с размером на NAS
    const chk = await this.api(token, `files/${j.id}?fields=id,size`);
    const remote = chk.ok ? Number((await chk.json()).size) : NaN;
    if (remote !== size) throw new Error(`Google Drive: размер «${name}» не совпал (${remote} ≠ ${size})`);
    return j.id as string;
  }

  /** Отправить свежие копии. force — даже если сегодня уже отправляли. Возвращает краткий итог. */
  async run(force = false): Promise<{ ok: boolean; detail: string }> {
    const st = await this.state();
    if (!st.enabled && !force) return { ok: true, detail: 'выключено' };
    const dir = loadConfig().BACKUP_DIR;
    const fail = async (detail: string) => { await this.save({ lastAt: new Date().toISOString(), lastOk: false, lastDetail: detail }); this.log.warn(detail); return { ok: false, detail }; };
    if (!dir) return fail('каталог резервных копий не смонтирован (BACKUP_DIR)');
    const cred = await this.credential();
    if (!cred) return fail('нет подключения Google с доступом к Google Drive — на странице «Google Sheets» нажмите «Подключить Google (запись и копии)»');
    let names: string[];
    try { names = await readdir(dir); } catch { return fail('каталог резервных копий недоступен'); }
    const newest = (re: RegExp) => names.filter((n) => re.test(n)).sort().at(-1);
    const dump = newest(/^pf-\d{8}-\d{6}\.dump$/), uploads = newest(/^uploads-\d{8}-\d{6}\.tgz$/);
    if (!dump) return fail('на NAS нет ни одной копии базы');
    const want = [dump, `${dump}.sha256`, uploads].filter((n): n is string => !!n && names.includes(n));
    const done = new Set((st.uploaded ?? []).map((u) => u.name));
    const todo = want.filter((n) => !done.has(n));
    if (!todo.length) { await this.save({ lastAt: new Date().toISOString(), lastOk: true, lastDetail: `свежая копия ${dump} уже в Google Drive` }); return { ok: true, detail: 'нечего отправлять' }; }
    try {
      const token = await this.client.accessToken(cred.refreshTokenEnc);
      const folderId = await this.ensureFolder(token, st);
      const uploaded = [...(st.uploaded ?? [])];
      let bytes = 0;
      for (const n of todo) {
        const p = join(dir, n), size = (await stat(p)).size;
        const id = await this.uploadFile(token, folderId, p, n, size);
        uploaded.push({ name: n, id, at: new Date().toISOString(), size });
        bytes += size;
      }
      // старые копии в Drive удаляем (только свои файлы), но не меньше 7 последних копий базы
      const cutoff = Date.now() - st.keepDays * 86400_000;
      const dumps = uploaded.filter((u) => u.name.endsWith('.dump')).sort((a, b) => a.name.localeCompare(b.name));
      const protect = new Set(dumps.slice(-7).map((u) => u.name.replace(/\.dump$/, '')));
      const keep: typeof uploaded = [];
      for (const u of uploaded) {
        const stem = u.name.replace(/\.dump(\.sha256)?$/, '');
        if (new Date(u.at).getTime() >= cutoff || protect.has(stem) || u.name === uploads) { keep.push(u); continue; }
        const r = await this.api(token, `files/${u.id}`, { method: 'DELETE' });
        if (!r.ok && r.status !== 404) keep.push(u);
      }
      const detail = `отправлено: ${todo.join(', ')} (${(bytes / 1048576).toFixed(1)} МБ) в папку «${FOLDER}» (${cred.email ?? 'Google'}); копий базы в Drive: ${keep.filter((u) => u.name.endsWith('.dump')).length}`;
      await this.save({ folderId, folderOwner: cred.email, uploaded: keep, lastAt: new Date().toISOString(), lastOk: true, lastDetail: detail });
      this.log.log(detail);
      return { ok: true, detail };
    } catch (e) {
      return fail((e as Error).message);
    }
  }
}
