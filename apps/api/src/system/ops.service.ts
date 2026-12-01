import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';

const KEY = 'heartbeat';
export interface HeartbeatState { url: string | null; lastAt?: string | null; lastOk?: boolean | null; lastDetail?: string | null }
export interface UpdateState { at?: string; status?: 'idle' | 'checking' | 'running' | 'ok' | 'failed' | 'waiting-ci'; current?: string | null; available?: string | null; detail?: string | null; mode?: string | null }

/** Внешний сторож («пинг» healthchecks.io и т. п.) и обмен с NAS для обновления из GitHub. */
@Injectable()
export class OpsService {
  private log = new Logger('Ops');
  constructor(private prisma: PrismaService) {}

  async heartbeat(): Promise<HeartbeatState> {
    const v = (await this.prisma.appSetting.findUnique({ where: { key: KEY } }))?.value as Partial<HeartbeatState> | undefined;
    return { url: v?.url ?? null, lastAt: v?.lastAt ?? null, lastOk: v?.lastOk ?? null, lastDetail: v?.lastDetail ?? null };
  }
  private async saveHb(patch: Partial<HeartbeatState>, userId?: string) {
    const value = { ...(await this.heartbeat()), ...patch } as unknown as Prisma.InputJsonValue;
    await this.prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value, updatedById: userId ?? null }, update: { value } });
  }

  /** Адрес проверяется: только https (адрес вводит администратор; в него уходит лишь «жив» и список проблем без данных). */
  async setHeartbeatUrl(url: string | null, userId: string) {
    if (url) {
      let u: URL;
      try { u = new URL(url); } catch { throw new BadRequestException('Это не адрес'); }
      if (u.protocol !== 'https:' && !(loadConfig().NODE_ENV === 'test' && u.hostname === '127.0.0.1')) throw new BadRequestException('Нужен адрес https://…');
    }
    await this.saveHb({ url, lastAt: null, lastOk: null, lastDetail: null }, userId);
  }

  /**
   * Пинг раз в 5 минут из воркера. Если пингов нет (NAS выключен, нет интернета, воркер упал) — внешний сервис сам
   * присылает тревогу. При ошибках «Системы» шлём «/fail» с перечнем проблем (сервис тоже сообщает).
   */
  async ping(status: { status: string; checks: { status: string; title: string; detail: string }[] }) {
    const hb = await this.heartbeat();
    if (!hb.url) return null;
    const bad = status.checks.filter((c) => c.status === 'error');
    const url = bad.length ? `${hb.url.replace(/\/$/, '')}/fail` : hb.url;
    const body = bad.length ? bad.map((c) => `${c.title}: ${c.detail}`).join('\n').slice(0, 2000) : 'ok';
    try {
      const r = await fetch(url, { method: 'POST', body, headers: { 'content-type': 'text/plain; charset=utf-8', 'user-agent': 'ProcurementFinance/1.0' }, signal: AbortSignal.timeout(15_000) });
      await this.saveHb({ lastAt: new Date().toISOString(), lastOk: r.ok, lastDetail: r.ok ? (bad.length ? `сообщено о проблемах: ${bad.length}` : 'всё в порядке') : `сервис ответил HTTP ${r.status}` });
      return r.ok;
    } catch (e) {
      await this.saveHb({ lastAt: new Date().toISOString(), lastOk: false, lastDetail: `не удалось связаться: ${(e as Error).message}` });
      return false;
    }
  }

  // ---- обновление из GitHub: приложение только оставляет заявку; само обновление выполняет NAS (deploy/auto-update.sh) ----
  private dir() { return loadConfig().OPS_DIR ?? null; }

  async updateState(): Promise<{ configured: boolean; state: UpdateState | null; request: { at: string; byEmail: string } | null }> {
    const d = this.dir();
    if (!d) return { configured: false, state: null, request: null };
    const read = async <T>(f: string) => { try { return JSON.parse(await readFile(join(d, f), 'utf8')) as T; } catch { return null; } };
    return { configured: true, state: await read<UpdateState>('update-state.json'), request: await read<{ at: string; byEmail: string }>('update-request.json') };
  }

  async requestUpdate(byEmail: string) {
    const d = this.dir();
    if (!d) throw new BadRequestException('Обновление из приложения не настроено на сервере (OPS_DIR, deploy/auto-update.sh)');
    await mkdir(d, { recursive: true });
    const tmp = join(d, `.update-request.${process.pid}.tmp`), value = { at: new Date().toISOString(), byEmail };
    await writeFile(tmp, JSON.stringify(value));
    await rename(tmp, join(d, 'update-request.json'));
    this.log.log(`Заявка на обновление: ${byEmail}`);
    return value;
  }
}
