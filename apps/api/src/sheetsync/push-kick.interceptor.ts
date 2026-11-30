import { CallHandler, ConflictException, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { GoogleSyncService } from '../google/google-sync.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * После любой успешной правки данных в приложении (POST/PUT/PATCH/DELETE) запускает синхронизацию источников с записью в таблицу —
 * с задержкой 1,5 с, чтобы серия правок (например, массовое действие) ушла одним запросом. Так правка приложения оказывается
 * в таблице через пару секунд, а не через минуту. Ошибки не мешают исходному запросу; если синхронизация уже идёт — подхватит следующий такт воркера.
 */
@Injectable()
export class PushKickInterceptor implements NestInterceptor {
  private log = new Logger('PushKick');
  private timer: NodeJS.Timeout | null = null;
  constructor(private prisma: PrismaService, private sync: GoogleSyncService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<{ method: string; path?: string; url?: string }>();
    const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    const path = req.path ?? req.url ?? '';
    // свои маршруты синхронизации не запускают запись сами (иначе цикл), кроме действий над данными: «вернуть как было» и «в архив»
    const dataAction = /^\/api\/sheet-sync\/changes\/\d+\/(revert|archive)$/.test(path);
    const own = !dataAction && (path.startsWith('/api/google') || path.startsWith('/api/sheet-sync') || path.startsWith('/api/auth'));
    return next.handle().pipe(tap(() => { if (mutating && !own) this.kick(); }));
  }

  private kick() {
    if (this.timer) return;
    scheduled = true;
    this.timer = setTimeout(() => {
      this.timer = null;
      scheduled = false;
      pending = (async () => {
        try {
          const sources = await this.prisma.googleSource.findMany({ where: { liveSync: true, writeBack: true }, select: { id: true } });
          for (const s of sources) { try { await this.sync.sync(s.id, null); } catch (e) { if (!(e instanceof ConflictException)) this.log.warn(`Запись в таблицу: ${(e as Error).message}`); } }
        } catch (e) { this.log.warn(`Запись в таблицу: ${(e as Error).message}`); }
      })().finally(() => { pending = null; });
    }, 1500);
    this.timer.unref?.();
  }
}

let scheduled = false;
let pending: Promise<void> | null = null;
/** Дождаться, пока запланированная и идущая фоновая запись закончатся (для тестов и плавной остановки). */
export async function pushKickIdle(timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while ((scheduled || pending) && Date.now() < until) { if (pending) await pending; else await new Promise((r) => setTimeout(r, 50)); }
}
