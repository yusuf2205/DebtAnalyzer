import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { ClientIp, CurrentUser, RequirePermission } from './decorators';

const KEY = 'onboardingTour';

/**
 * Подсказки для новых пользователей: при первом входе сайт коротко показывает главные разделы и кнопки.
 * Один раз на сотрудника (на любом устройстве) — отметка tourSeenAt; заново — кнопка «Подсказки» в меню.
 * Администратор может выключить показ при входе для всех («Система» → «Подсказки для новых пользователей»).
 */
@Controller('auth/tour')
export class TourController {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  private async enabled() {
    const v = (await this.prisma.appSetting.findUnique({ where: { key: KEY } }))?.value as { enabled?: unknown } | undefined;
    return v?.enabled !== false;
  }

  /** Показать ли подсказки при входе: ещё не проходил и показ включён. */
  @Get()
  async get(@CurrentUser() u: AuthUser) {
    const me = await this.prisma.user.findUnique({ where: { id: u.id }, select: { tourSeenAt: true } });
    return { show: !me?.tourSeenAt && (await this.enabled()), seenAt: me?.tourSeenAt ?? null };
  }

  /** Прошёл или пропустил — больше при входе не показывать. */
  @Post('done')
  @HttpCode(204)
  async done(@CurrentUser() u: AuthUser) {
    await this.prisma.user.updateMany({ where: { id: u.id, tourSeenAt: null }, data: { tourSeenAt: new Date() } });
  }

  @Get('settings')
  @RequirePermission('settings.manage')
  async settings() { return { enabled: await this.enabled() }; }

  @Put('settings')
  @RequirePermission('settings.manage')
  async setSettings(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { enabled } = parse(z.object({ enabled: z.boolean() }), body);
    const before = { enabled: await this.enabled() };
    await this.prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: { enabled } }, update: { value: { enabled } } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'settings.onboarding_tour', entity: 'AppSetting', entityId: KEY, before, after: { enabled }, ip });
    return { enabled };
  }
}
