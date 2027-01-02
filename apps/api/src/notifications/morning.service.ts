import { Injectable, Logger } from '@nestjs/common';
import { dec, money, type Dec } from '@pf/shared';
import { loadConfig } from '../config';
import { fmtAmount, shownContractNo } from '../memos/memo-format';
import { PrismaService } from '../prisma/prisma.service';
import { DigestService } from './digest.service';
import { localParts } from './notifications.service';
import { PushService, type PushMessage } from './push.service';

const STATE_KEY = 'morningPushState';
const MAX_LINES = 6;
const RU_MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const ruDay = (iso: string) => `${Number(iso.slice(8, 10))} ${RU_MONTHS[Number(iso.slice(5, 7)) - 1]}`;
const addDays = (iso: string, n: number) => new Date(new Date(`${iso}T00:00:00Z`).getTime() + n * 86400_000).toISOString().slice(0, 10);
const sums = (rows: { currency: string; amount: Dec }[]) => {
  const m = new Map<string, Dec>();
  for (const r of rows) m.set(r.currency, (m.get(r.currency) ?? dec(0)).plus(r.amount));
  return [...m].map(([c, v]) => `${fmtAmount(money(v).toFixed(2))} ${c}`).join(' + ');
};

/** Дни, за которые напоминаем о сроке оплаты: за 3 дня и в сам день. */
export const DUE_LEAD_DAYS = [3, 0] as const;

/**
 * Только суперадминистраторам, на телефон и компьютер (push и колокольчик):
 *  • утренняя сводка по будням — что к оплате сегодня, просрочено, ждёт подтверждения и согласования, что оплачено вчера;
 *  • напоминание о сроке оплаты по заявкам — за 3 дня и в день оплаты (каждый день, и в выходные).
 * Запускает воркер в 8:00 по времени офиса; повторный запуск в тот же день ничего не отправляет.
 */
@Injectable()
export class MorningService {
  private log = new Logger('Morning');
  constructor(private prisma: PrismaService, private digest: DigestService, private push: PushService) {}

  recipients() { return this.prisma.user.findMany({ where: { role: 'SUPER_ADMIN', isActive: true, deletedAt: null }, select: { id: true } }); }

  today(now = new Date()) { return localParts(now, loadConfig().APP_TIMEZONE); }

  /** Сводка на сегодня (push: заголовок + несколько строк). */
  async summary(today: string): Promise<PushMessage> {
    const d = await this.digest.build(3);
    const due = await this.prisma.paymentRequest.findMany({ where: { status: 'APPROVED', dueDate: new Date(today) }, select: { amount: true, currency: true } });
    const memos = await this.prisma.memoApproval.count({ where: { status: 'PENDING', memo: { status: 'ACTIVE' } } });
    const lines: string[] = [];
    lines.push(due.length ? `💰 К оплате сегодня по заявкам: ${due.length} — ${sums(due.map((r) => ({ currency: r.currency, amount: dec(r.amount.toString()) })))}` : '💰 Сегодня по заявкам платить нечего');
    if (d.overdue.count) lines.push(`⚠ Просрочено: ${d.overdue.count}${d.overdue.totalUzs ? ` — ${fmtAmount(money(dec(d.overdue.totalUzs)).toFixed(2))} UZS` : ''}`);
    if (d.requests.overdue) lines.push(`⏰ Заявок с прошедшим сроком: ${d.requests.overdue}`);
    if (d.pending.count) lines.push(`🕑 Ждут подтверждения: ${d.pending.count} платеж.`);
    if (d.requests.awaiting || memos) lines.push(`✍️ Ждут согласования: заявок ${d.requests.awaiting}${memos ? `, шагов записок ${memos}` : ''}`);
    lines.push(d.paid.count ? `💸 Вчера оплачено: ${d.paid.byCurrency.map((x) => `${fmtAmount(x.amount)} ${x.currency}`).join(' + ')}` : '💸 Вчера оплат не было');
    if (d.system.status !== 'ok') lines.push(`🛠 Система: есть замечания (${d.system.problems.length})`);
    return { title: `☀️ Сводка на ${ruDay(today)}`, body: lines.join('\n'), url: '/dashboard' };
  }

  /** Напоминания о сроке оплаты: по одному уведомлению на «сегодня» и «через 3 дня», если есть заявки. */
  async dueReminders(today: string): Promise<PushMessage[]> {
    const out: PushMessage[] = [];
    for (const lead of DUE_LEAD_DAYS) {
      const day = addDays(today, lead);
      const rows = await this.prisma.paymentRequest.findMany({
        where: { status: { in: ['APPROVED', 'REQUESTED'] }, dueDate: new Date(day) },
        select: { amount: true, currency: true, status: true, contract: { select: { number: true, supplier: { select: { name: true } } } } },
        orderBy: { amount: 'desc' },
      });
      if (!rows.length) continue;
      const list = rows.slice(0, MAX_LINES).map((r) => `• ${r.contract.supplier.name} · №${shownContractNo(r.contract.number) || '—'} — ${fmtAmount(r.amount.toString())} ${r.currency}${r.status === 'REQUESTED' ? ' (ещё не согласована)' : ''}`);
      if (rows.length > MAX_LINES) list.push(`… и ещё ${rows.length - MAX_LINES}`);
      const total = sums(rows.map((r) => ({ currency: r.currency, amount: dec(r.amount.toString()) })));
      out.push({
        title: lead === 0 ? `⏰ Сегодня срок оплаты: ${rows.length} — ${total}` : `📅 Через ${lead} дня (${ruDay(day)}) срок оплаты: ${rows.length} — ${total}`,
        body: list.join('\n'), url: '/payment-requests',
      });
    }
    return out;
  }

  /** Утренний запуск. force — отправить ещё раз сегодня (кнопка «Прислать сейчас»). */
  async run(now = new Date(), force = false): Promise<{ users: number; sent: number; skipped?: boolean }> {
    const lp = this.today(now);
    const st = (await this.prisma.appSetting.findUnique({ where: { key: STATE_KEY } }))?.value as { date?: string } | undefined;
    if (!force && st?.date === lp.date) return { users: 0, sent: 0, skipped: true };
    if (!force) await this.prisma.appSetting.upsert({ where: { key: STATE_KEY }, create: { key: STATE_KEY, value: { date: lp.date } }, update: { value: { date: lp.date } } });
    const users = await this.recipients();
    if (!users.length) return { users: 0, sent: 0 };
    const msgs: PushMessage[] = [];
    if (force || lp.weekday <= 5) msgs.push(await this.summary(lp.date));
    msgs.push(...(await this.dueReminders(lp.date)));
    let sent = 0;
    for (const u of users) for (const m of msgs) { await this.push.notify(u.id, m); sent++; }
    this.log.log(`утро ${lp.date}: ${msgs.length} уведомл. × ${users.length} суперадмин.`);
    return { users: users.length, sent };
  }
}
