import { Body, Controller, ForbiddenException, HttpCode, HttpException, Post, Req } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import { AuthService } from '../auth/auth.service';
import { sessionCookieName } from '../auth/cookie';
import { ClientIp, CurrentUser, Public } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { MorningService } from './morning.service';
import { parse } from '../common/zod';
import { fmtAmount } from '../memos/memo-format';
import { MemoApprovalService } from '../memos/memo-approval.service';
import { PaymentsController } from '../payments/payments.controller';
import { PushService } from './push.service';

const errText = (e: unknown) => {
  if (e instanceof HttpException) {
    const r = e.getResponse() as string | { message?: string | string[] };
    const m = typeof r === 'string' ? r : Array.isArray(r.message) ? r.message.join('; ') : r.message;
    return m || e.message;
  }
  return 'Не получилось — откройте приложение';
};

/**
 * Кнопка прямо в push-уведомлении («✅ Согласовать» записку, «✅ Подтвердить» платёж). Вызывает служебный скрипт
 * браузера, поэтому CSRF-заголовка нет — его заменяет подписанный токен действия из уведомления. Кроме токена нужен
 * и действующий вход этого же сотрудника на устройстве (cookie): перехваченный токен без входа ничего не сделает.
 * Ответ всегда 200 — служебный скрипт показывает текст результата новым уведомлением.
 */
@Controller('push')
export class PushActController {
  constructor(private push: PushService, private auth: AuthService, private approval: MemoApprovalService, private moduleRef: ModuleRef, private morning: MorningService) {}

  /** Суперадмину: прислать утреннюю сводку и напоминания о сроках оплаты прямо сейчас (проверить, как они выглядят). */
  @Post('morning')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async morningNow(@CurrentUser() u: AuthUser) {
    if (u.role !== 'SUPER_ADMIN') throw new ForbiddenException('Утренняя сводка — только для суперадминистратора');
    return this.morning.run(new Date(), true);
  }

  @Public()
  @Post('act')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async act(@Body() body: unknown, @Req() req: Request, @ClientIp() ip: string | null) {
    const { token } = parse(z.object({ token: z.string().min(10).max(1000) }), body);
    const t = await this.push.verifyAct(token);
    if (!t) return { ok: false, title: 'Уведомление устарело', message: 'Откройте приложение и решите там.' };
    const cookie = (req as Request & { cookies?: Record<string, string> }).cookies?.[sessionCookieName()];
    const user = cookie ? await this.auth.validate(cookie) : null;
    if (!user || user.id !== t.u || user.mustChangePassword) return { ok: false, title: 'Нужно войти', message: 'Войдите в приложение на этом устройстве под своим именем.' };
    try {
      if (t.k === 'memo') {
        const r = await this.approval.decide(t.i, user, 'approve', null, 'push', ip);
        return { ok: true, title: `✅ Записка ${r.number} согласована`, message: r.next ? `Ваш шаг «${r.title}» согласован — записка передана следующему согласующему.` : 'Автору отправлено сообщение, бухгалтерия может оплачивать.' };
      }
      if (!user.permissions.includes('payments.approve')) return { ok: false, title: 'Недостаточно прав', message: 'Подтверждать платежи может только финансист.' };
      const p = await this.moduleRef.get(PaymentsController, { strict: false }).approve(user, t.i, {}, ip) as { amount: { toString(): string }; currency: string; contract?: { number?: string | null; supplier?: { name?: string } } };
      return { ok: true, title: '✅ Платёж подтверждён', message: `${p.contract?.supplier?.name ?? ''} — ${fmtAmount(p.amount.toString())} ${p.currency}`.trim() };
    } catch (e) {
      return { ok: false, title: 'Не выполнено', message: errText(e) };
    }
  }
}
