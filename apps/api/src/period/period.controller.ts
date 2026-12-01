import { BadRequestException, Body, Controller, Get, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, RequirePermission } from '../auth/decorators';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { PeriodService } from './period.service';

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)), 'Некорректная дата');
const lastDayOfMonth = (iso: string) => { const [y, m] = iso.split('-').map(Number); return new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10); };

@Controller('period')
export class PeriodController {
  constructor(private period: PeriodService, private prisma: PrismaService, private audit: AuditService) {}

  /** Что закрыто и сколько платежей в каждом из последних месяцев (для решения «можно ли закрывать»). */
  @Get()
  @RequirePermission('payments.view')
  async get() {
    const lock = await this.period.get();
    const rows = await this.prisma.$queryRaw<{ m: string; total: bigint; open: bigint }[]>`
      SELECT to_char(date_trunc('month', "paymentDate"), 'YYYY-MM') AS m, count(*)::bigint AS total,
             count(*) FILTER (WHERE status IN ('DRAFT','PENDING'))::bigint AS open
      FROM "Payment" WHERE "paymentDate" >= (current_date - interval '13 months') GROUP BY 1 ORDER BY 1 DESC`;
    const today = new Date().toISOString().slice(0, 10);
    // последние 12 месяцев, кроме текущего (его закрывать рано)
    const months: { month: string; lastDay: string; closed: boolean; payments: number; unfinished: number }[] = [];
    const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
    for (let i = 1; i <= 12; i++) {
      const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
      const month = x.toISOString().slice(0, 7), r = rows.find((y) => y.m === month);
      months.push({ month, lastDay: lastDayOfMonth(`${month}-01`), closed: !!lock.closedThrough && lastDayOfMonth(`${month}-01`) <= lock.closedThrough, payments: Number(r?.total ?? 0), unfinished: Number(r?.open ?? 0) });
    }
    return { closedThrough: lock.closedThrough, history: lock.history.slice(-20).reverse(), months };
  }

  /** Закрыть месяцы по конец указанного месяца включительно. Незавершённые (черновик/на подтверждении) платежи в нём мешают закрытию. */
  @Post('close')
  @RequirePermission('payments.approve')
  async close(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { month } = parse(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/, 'Месяц: ГГГГ-ММ') }).strict(), body);
    const through = lastDayOfMonth(`${month}-01`);
    if (through >= new Date().toISOString().slice(0, 10)) throw new BadRequestException('Закрыть можно только завершившийся месяц');
    const lock = await this.period.get();
    if (lock.closedThrough && through <= lock.closedThrough) throw new BadRequestException('Этот месяц уже закрыт');
    const unfinished = await this.prisma.payment.count({ where: { status: { in: ['DRAFT', 'PENDING'] }, paymentDate: { lte: new Date(through) } } });
    if (unfinished) throw new BadRequestException({ message: `В закрываемом периоде ${unfinished} незавершённых платежей (черновики или ожидают подтверждения). Подтвердите, отклоните или отмените их.`, code: 'PERIOD_UNFINISHED', unfinished });
    const next = { closedThrough: through, history: [...lock.history, { at: new Date().toISOString(), byEmail: u.email, action: 'close' as const, from: lock.closedThrough, to: through }].slice(-100) };
    await this.period.save(next, u.id);
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'period.close', entity: 'AppSetting', entityId: 'periodLock', before: { closedThrough: lock.closedThrough }, after: { closedThrough: through }, ip });
    return { closedThrough: through };
  }

  /** Открыть период обратно (с указанного месяца): только с причиной, остаётся в истории и журнале. */
  @Post('reopen')
  @RequirePermission('payments.approve')
  async reopen(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { month, reason } = parse(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), reason: z.string().trim().min(5, 'Укажите причину (не короче 5 символов)').max(500) }).strict(), body);
    const lock = await this.period.get();
    if (!lock.closedThrough) throw new BadRequestException('Закрытых периодов нет');
    const first = `${month}-01`;
    if (first > lock.closedThrough) throw new BadRequestException('Этот месяц и так открыт');
    const prev = new Date(`${first}T00:00:00Z`); prev.setUTCDate(0);
    const to = prev.toISOString().slice(0, 10);
    const closedThrough = dateStr.safeParse(to).success && to >= '2000-01-01' ? to : null;
    const next = { closedThrough, history: [...lock.history, { at: new Date().toISOString(), byEmail: u.email, action: 'reopen' as const, from: lock.closedThrough, to: closedThrough, reason }].slice(-100) };
    await this.period.save(next, u.id);
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'period.reopen', entity: 'AppSetting', entityId: 'periodLock', before: { closedThrough: lock.closedThrough }, after: { closedThrough }, meta: { reason }, ip });
    return { closedThrough };
  }
}
