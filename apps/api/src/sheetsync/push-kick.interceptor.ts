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
    const own = path.startsWith('/api/google') || path.startsWith('/api/sheet-sync') || path.startsWith('/api/auth');
    return next.handle().pipe(tap(() => { if (mutating && !own) this.kick(); }));
  }

  private kick() {
    if (this.timer) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      try {
        const sources = await this.prisma.googleSource.findMany({ where: { liveSync: true, writeBack: true }, select: { id: true } });
        for (const s of sources) { try { await this.sync.sync(s.id, null); } catch (e) { if (!(e instanceof ConflictException)) this.log.warn(`Запись в таблицу: ${(e as Error).message}`); } }
      } catch (e) { this.log.warn(`Запись в таблицу: ${(e as Error).message}`); }
    }, 1500);
    this.timer.unref?.();
  }
}
