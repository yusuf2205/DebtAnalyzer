import { Injectable } from '@nestjs/common';
import { dec, money, weekOfDate, weekRange, type Dec } from '@pf/shared';
import { AnalyticsService, portfolioFilters } from '../analytics/analytics.service';
import { buildCells, overdueByCell } from '../calendar/plan-fact';
import { PrismaService } from '../prisma/prisma.service';
import { fmtAmount, fmtDateRu, shownContractNo } from './memo-format';
import { MemosService } from './memos.service';

const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MAX_ITEMS = 10;
export const tzToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.APP_TZ || 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export interface ReminderItem { contractId: string; number: string | null; supplier: string; currency: string; amount: string; debt: string }
export interface Reminder { overdue: ReminderItem[]; week: ReminderItem[]; weekLabel: string; today: string }

/**
 * Личные утренние напоминания менеджеру (бот документов): по ЕГО договорам (заведённым им самим) —
 * что просрочено (невыполненный план прошедших недель, не больше долга) и что запланировано на текущую неделю.
 * Те же правила, что у блоков «Просрочено» и «Ближайшие платежи» на главной. Нечего напомнить — сообщения нет.
 */
@Injectable()
export class ReminderService {
  constructor(private prisma: PrismaService, private analytics: AnalyticsService, private memos: MemosService) {}

  async build(userId: string, today = tzToday()): Promise<Reminder> {
    const bounds = await this.analytics.weekBounds();
    const w = weekOfDate(today, bounds);
    const r = weekRange(w.year, w.month, w.week, bounds);
    const weekLabel = `W${w.week} ${MONTHS_GEN[w.month - 1]} (${r.from}–${r.to})`;
    const facts = (await this.analytics.portfolio({ ...portfolioFilters.parse({}), scope: { createdById: userId } })).filter((f) => f.debt.gt(0));
    if (!facts.length) return { overdue: [], week: [], weekLabel, today };
    const { plans, payments } = await this.analytics.planAndPayments(facts.map((f) => f.id));
    const cells = buildCells(plans, payments, bounds);
    const overdue = overdueByCell(cells.values(), new Map(facts.map((f) => [f.id, f.debt])), today, bounds);
    const overdueBy = new Map<string, Dec>();
    for (const [k, v] of overdue) { const id = k.split('|')[0]!; overdueBy.set(id, (overdueBy.get(id) ?? dec(0)).plus(v)); }
    const item = (f: (typeof facts)[number], v: Dec): ReminderItem => ({ contractId: f.id, number: f.number, supplier: f.supplier.name, currency: f.currency, amount: money(v).toFixed(2), debt: money(f.debt).toFixed(2) });
    const byId = new Map(facts.map((f) => [f.id, f]));
    const out: Reminder = { overdue: [], week: [], weekLabel, today };
    for (const [id, v] of overdueBy) out.overdue.push(item(byId.get(id)!, v));
    // Эта неделя: невыполненный план текущей недели, но не больше долга за вычетом просрочки
    for (const c of cells.values()) {
      if (c.year !== w.year || c.month !== w.month || c.week !== w.week) continue;
      const f = byId.get(c.contractId);
      if (!f) continue;
      const raw = c.plan.minus(c.fact), allowance = f.debt.minus(overdueBy.get(f.id) ?? dec(0));
      if (raw.lte(0) || allowance.lte(0)) continue;
      out.week.push(item(f, raw.lt(allowance) ? raw : allowance));
    }
    const big = (a: ReminderItem, b: ReminderItem) => a.currency.localeCompare(b.currency) || Number(b.amount) - Number(a.amount);
    out.overdue.sort(big); out.week.sort(big);
    return out;
  }

  /** Текст сообщения (null — напоминать нечего). */
  text(name: string, r: Reminder): string | null {
    if (!r.overdue.length && !r.week.length) return null;
    const line = (x: ReminderItem, i: number) => `${i + 1}) ${x.supplier} · №${shownContractNo(x.number) || '—'} — ${fmtAmount(x.amount)} ${x.currency}`;
    const total = (l: ReminderItem[]) => {
      const m = new Map<string, Dec>();
      for (const x of l) m.set(x.currency, (m.get(x.currency) ?? dec(0)).plus(x.amount));
      return [...m].map(([c, v]) => `${fmtAmount(money(v).toFixed(2))} ${c}`).join(' + ');
    };
    const out = [`🔔 ${name}, ваши платежи на ${fmtDateRu(r.today)}`];
    if (r.overdue.length) {
      out.push('', `⏰ Просрочено — ${r.overdue.length} (${total(r.overdue)}):`);
      r.overdue.slice(0, MAX_ITEMS).forEach((x, i) => out.push(line(x, i)));
      if (r.overdue.length > MAX_ITEMS) out.push(`… и ещё ${r.overdue.length - MAX_ITEMS}`);
    }
    if (r.week.length) {
      out.push('', `📅 На этой неделе, ${r.weekLabel} — ${r.week.length} (${total(r.week)}):`);
      r.week.slice(0, MAX_ITEMS).forEach((x, i) => out.push(line(x, i)));
      if (r.week.length > MAX_ITEMS) out.push(`… и ещё ${r.week.length - MAX_ITEMS}`);
    }
    const url = this.memos.appUrl('/calendar');
    if (url) out.push('', `🔗 Календарь платежей: ${url}`);
    out.push('', 'Записку на оплату — кнопкой ниже. Выключить напоминания: /remind');
    return out.join('\n');
  }

  /** Договоры для кнопок «Записка» (сначала просроченные), без повторов. */
  buttons(r: Reminder, max = 5) {
    const seen = new Set<string>();
    return [...r.overdue, ...r.week].filter((x) => !seen.has(x.contractId) && seen.add(x.contractId)).slice(0, max);
  }

  /** Кому слать: подключён бот, напоминания включены, пользователь активен и может делать записки. */
  async recipients() {
    const links = await this.prisma.telegramLink.findMany({ select: { chatId: true, userId: true } });
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: links.map((l) => l.userId) }, isActive: true, deletedAt: null, botReminders: true }, select: { id: true } })).map((u) => [u.id, u]));
    return links.filter((l) => users.has(l.userId));
  }
}
