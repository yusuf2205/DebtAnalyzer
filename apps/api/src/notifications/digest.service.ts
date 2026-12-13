import { Injectable } from '@nestjs/common';

/** Сводка для администраторов: видит все договоры. */
const SYSTEM_VIEWER = { id: 'system', permissions: ['contracts.all'] } as unknown as import('../common/types').AuthUser;
import { ModuleRef } from '@nestjs/core';
import { DashboardController } from '../analytics/dashboard.controller';
import { CURRENCIES, dec, money, type Dec } from '@pf/shared';
import { loadConfig } from '../config';
import { DataQualityService } from '../dataquality/dataquality.service';
import { PrismaService } from '../prisma/prisma.service';
import { SystemController } from '../system/system.controller';

export interface DigestInclude { overdue: boolean; upcoming: boolean; pending: boolean; plant: boolean; fx: boolean; system: boolean; paid: boolean; requests: boolean; quality: boolean }
export const DEFAULT_INCLUDE: DigestInclude = { overdue: true, upcoming: true, pending: true, plant: true, fx: true, system: true, paid: true, requests: true, quality: true };

interface Line { number: string | null; supplier: string; amount: string; currency: string; period?: string }
export interface Digest {
  date: string;
  overdue: { count: number; totalUzs: string | null; byCurrency: { currency: string; amount: string }[]; items: Line[] };
  upcoming: { horizonDays: number; count: number; totalUzs: string | null; byCurrency: { currency: string; amount: string }[]; items: Line[] };
  pending: { count: number; oldestDays: number | null };
  plant: { mood: string; stage: number; message: string; daysToNextMood: number | null } | null;
  fx: { pending: number };
  system: { status: 'ok' | 'warn' | 'error'; problems: { title: string; detail: string; status: string }[] };
  uzsNote: string | null;
  /** Оплачено вчера: подтверждённые платежи приложения с датой «вчера» и приросты «Оплачено» из таблицы, замеченные вчера. */
  paid: { date: string; count: number; byCurrency: { currency: string; amount: string }[]; items: Line[] };
  /** Заявки на оплату: к оплате на 7 дней (согласованные), просроченные, ждут согласования. */
  requests: { week: { count: number; byCurrency: { currency: string; amount: string }[] }; overdue: number; awaiting: number };
  quality: { blocked: number; openIssues: number };
}

const fmt = (v: string | number | null | undefined) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('ru-RU', { maximumFractionDigits: 2 }));
const byCur = (rows: { currency: string; amount: string }[]) => rows.map((r) => `${fmt(r.amount)} ${r.currency}`).join(', ');
const ruDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const MOOD: Record<string, string> = { healthy: 'здоров', thirsty: 'хочет пить', wilting: 'вянет', dead: 'погиб' };

/** Сводка для уведомлений: те же расчёты, что на Dashboard (без дублирования логики), плюс очередь подтверждений и состояние системы. */
@Injectable()
export class DigestService {
  constructor(private prisma: PrismaService, private moduleRef: ModuleRef) {}

  async build(horizonDays = 3): Promise<Digest> {
    const dash = await this.moduleRef.get(DashboardController, { strict: false }).get({ horizon: String(horizonDays), status: 'ACTIVE' }, SYSTEM_VIEWER);   // сводка — по всему портфелю
    const sys = await this.moduleRef.get(SystemController, { strict: false }).status();
    const [pendingCount, oldest, fxPending] = await Promise.all([
      this.prisma.payment.count({ where: { status: 'PENDING' } }),
      this.prisma.payment.findFirst({ where: { status: 'PENDING' }, orderBy: { submittedAt: 'asc' }, select: { submittedAt: true, createdAt: true } }),
      this.prisma.fxRate.groupBy({ by: ['currency'], where: { status: 'PENDING_CONFIRMATION' } }).then((g) => g.length),   // валют со свежим курсом на подтверждение
    ]);
    const oneLine = (t: string | null | undefined, max: number) => { const v = (t ?? '').replace(/\s+/g, ' ').trim(); return v.length > max ? `${v.slice(0, max - 1)}…` : v; };
    const line = (x: any): Line => ({ number: x.number ? oneLine(x.number, 70) : null, supplier: oneLine(x.supplier?.name, 50), amount: x.amount, currency: x.currency, period: x.from ? `${x.from.slice(5)}…${x.to.slice(5)}` : undefined });
    const since = oldest ? (oldest.submittedAt ?? oldest.createdAt) : null;
    return {
      date: dash.asOf,
      overdue: { count: dash.overdue.items.length, totalUzs: (dash.overdue as any).totalUzs ?? null, byCurrency: dash.overdue.byCurrency.map((r: any) => ({ currency: r.currency, amount: r.amount })), items: dash.overdue.items.slice(0, 5).map(line) },
      upcoming: { horizonDays, count: dash.upcoming.items.length, totalUzs: (dash.upcoming as any).totalUzs ?? null, byCurrency: dash.upcoming.byCurrency.map((r: any) => ({ currency: r.currency, amount: r.amount })), items: dash.upcoming.items.slice(0, 5).map(line) },
      pending: { count: pendingCount, oldestDays: since ? Math.floor((Date.now() - since.getTime()) / 86_400_000) : null },
      plant: dash.plant ? { mood: dash.plant.mood, stage: dash.plant.stage, message: dash.plant.message, daysToNextMood: dash.plant.daysToNextMood } : null,
      fx: { pending: fxPending },
      system: { status: sys.status, problems: sys.checks.filter((c) => c.status !== 'ok').map((c) => ({ title: c.title, detail: c.detail, status: c.status })) },
      uzsNote: dash.rates.uzsNote ?? null,
      paid: await this.paidYesterday(oneLine),
      requests: await this.requestsInfo(dash.asOf),
      quality: await this.moduleRef.get(DataQualityService, { strict: false }).summary().then((c) => ({ blocked: c.blocked, openIssues: c.openIssues })).catch(() => ({ blocked: 0, openIssues: 0 })),
    };
  }

  private localDate(d: Date) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: loadConfig().APP_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  }

  private async paidYesterday(oneLine: (t: string | null | undefined, max: number) => string): Promise<Digest['paid']> {
    const yesterday = this.localDate(new Date(Date.now() - 86400_000));
    const by = new Map<string, Dec>();
    const items: (Line & { v: number })[] = [];
    const add = (cur: string, v: Dec, l: Line) => { by.set(cur, (by.get(cur) ?? dec(0)).plus(v)); items.push({ ...l, v: Number(v) }); };
    // платежи приложения (не учтённые уже через «Оплачено» таблицы — иначе посчитали бы дважды)
    const pays = await this.prisma.payment.findMany({ where: { status: 'APPROVED', kind: { in: ['PAYMENT', 'REFUND'] }, reflectedInOpening: false, paymentDate: new Date(yesterday) }, include: { contract: { select: { number: true, supplier: { select: { name: true } } } } } });
    for (const p of pays) add(p.currency, dec(p.signedAmount?.toString() ?? '0'), { number: p.contract.number ? oneLine(p.contract.number, 70) : null, supplier: oneLine(p.contract.supplier.name, 50), amount: p.signedAmount?.toFixed(2) ?? '0', currency: p.currency });
    // приросты «Оплачено» из таблицы, замеченные вчера (по местному времени)
    const ch = await this.prisma.sheetChange.findMany({ where: { kind: 'PAID', revertedAt: null, at: { gte: new Date(Date.now() - 3 * 86400_000) } } });
    const ids = [...new Set(ch.map((c) => c.contractId).filter(Boolean) as string[])];
    const cur = new Map((await this.prisma.contract.findMany({ where: { id: { in: ids } }, select: { id: true, currency: true } })).map((c) => [c.id, c.currency]));
    for (const c of ch) {
      if (this.localDate(c.at) !== yesterday || !c.contractId || !c.fromValue || !c.toValue) continue;
      const delta = dec(c.toValue).minus(c.fromValue);
      if (delta.isZero()) continue;
      const ccy = cur.get(c.contractId) ?? 'UZS';
      add(ccy, delta, { number: c.contractNo ? oneLine(c.contractNo, 70) : null, supplier: oneLine(c.supplierName, 50), amount: money(delta).toFixed(2), currency: ccy });
    }
    items.sort((a, b) => b.v - a.v);
    return { date: yesterday, count: items.length, byCurrency: CURRENCIES.filter((c) => by.has(c)).map((c) => ({ currency: c, amount: money(by.get(c)!).toFixed(2) })), items: items.slice(0, 5).map(({ v: _v, ...l }) => l) };
  }

  private async requestsInfo(today: string): Promise<Digest['requests']> {
    const week = new Date(new Date(`${today}T00:00:00Z`).getTime() + 6 * 86400_000);
    const [due, overdue, awaiting] = await Promise.all([
      this.prisma.paymentRequest.groupBy({ by: ['currency'], where: { status: 'APPROVED', dueDate: { gte: new Date(today), lte: week } }, _sum: { amount: true }, _count: true }),
      this.prisma.paymentRequest.count({ where: { status: 'APPROVED', dueDate: { lt: new Date(today) } } }),
      this.prisma.paymentRequest.count({ where: { status: 'REQUESTED' } }),
    ]);
    return { week: { count: due.reduce((a, x) => a + x._count, 0), byCurrency: CURRENCIES.filter((c) => due.some((x) => x.currency === c)).map((c) => ({ currency: c, amount: money(dec(due.find((x) => x.currency === c)!._sum.amount!.toString())).toFixed(2) })) }, overdue, awaiting };
  }

  render(d: Digest, include: DigestInclude = DEFAULT_INCLUDE, baseUrl?: string): { subject: string; text: string } {
    const out: string[] = [`Procurement Finance — сводка на ${ruDate(d.date)}`, ''];
    if (include.overdue) {
      out.push(d.overdue.count ? `⚠ Просрочено: ${d.overdue.count} обязательств${d.overdue.totalUzs ? `, всего ${fmt(d.overdue.totalUzs)} UZS` : `: ${byCur(d.overdue.byCurrency)}`}` : '✓ Просроченных обязательств нет');
      for (const x of d.overdue.items) out.push(`   • ${x.number ?? '—'} (${x.supplier}) — ${fmt(x.amount)} ${x.currency}`);
      if (d.overdue.count > d.overdue.items.length) out.push(`   … и ещё ${d.overdue.count - d.overdue.items.length}`);
      out.push('');
    }
    if (include.upcoming) {
      out.push(d.upcoming.count ? `📅 Ближайшие платежи (${d.upcoming.horizonDays} дн.): ${d.upcoming.count}${d.upcoming.totalUzs ? `, всего ${fmt(d.upcoming.totalUzs)} UZS` : `: ${byCur(d.upcoming.byCurrency)}`}` : `📅 На ближайшие ${d.upcoming.horizonDays} дн. плановых платежей нет`);
      for (const x of d.upcoming.items) out.push(`   • ${x.number ?? '—'} (${x.supplier}) — ${fmt(x.amount)} ${x.currency}${x.period ? `, ${x.period}` : ''}`);
      out.push('');
    }
    if (include.pending) {
      out.push(d.pending.count ? `🕑 Ждут подтверждения: ${d.pending.count} платежей${d.pending.oldestDays !== null ? `, самый старый — ${d.pending.oldestDays} дн.` : ''}` : '✓ Платежей на подтверждение нет');
      out.push('');
    }
    if (include.paid !== false) {
      out.push(d.paid.count ? `💸 Оплачено вчера: ${byCur(d.paid.byCurrency)} (${d.paid.count})` : '💸 Вчера оплат не было');
      for (const x of d.paid.items) out.push(`   • ${x.number ?? '—'} (${x.supplier}) — ${fmt(x.amount)} ${x.currency}`);
      out.push('');
    }
    if (include.requests !== false && (d.requests.week.count || d.requests.overdue || d.requests.awaiting)) {
      if (d.requests.week.count) out.push(`🗓 К оплате по заявкам на 7 дней: ${byCur(d.requests.week.byCurrency)} (${d.requests.week.count})`);
      if (d.requests.overdue) out.push(`⚠ Согласованные заявки с прошедшей датой: ${d.requests.overdue}`);
      if (d.requests.awaiting) out.push(`🕑 Заявок ждут согласования: ${d.requests.awaiting}`);
      out.push('');
    }
    if (include.quality !== false && (d.quality.blocked || d.quality.openIssues)) {
      out.push(`🔎 Качество данных: ${[d.quality.blocked ? `не загружено строк реестра — ${d.quality.blocked}` : null, d.quality.openIssues ? `замечаний к таблице — ${d.quality.openIssues}` : null].filter(Boolean).join(', ')}`);
      out.push('');
    }
    if (include.fx && d.fx.pending) { out.push(`💱 Курсов ждут подтверждения: ${d.fx.pending}${d.uzsNote ? ` (${d.uzsNote})` : ''}`); out.push(''); }
    if (include.plant && d.plant) { out.push(`🌱 Цветок: ${MOOD[d.plant.mood] ?? d.plant.mood}. ${d.plant.message}`); out.push(''); }
    if (include.system && d.system.problems.length) {
      out.push(`🛠 Система: ${d.system.status === 'error' ? 'есть проблемы' : 'есть предупреждения'}`);
      for (const p of d.system.problems) out.push(`   • ${p.title}: ${p.detail}`);
      out.push('');
    }
    if (baseUrl) out.push(baseUrl.replace(/\/$/, ''));
    const flags = [d.overdue.count ? `просрочено ${d.overdue.count}` : null, d.pending.count ? `ждут ${d.pending.count}` : null, d.system.status === 'error' ? 'проблемы системы' : null].filter(Boolean);
    return { subject: `Procurement Finance: сводка ${d.date}${flags.length ? ` (${flags.join(', ')})` : ''}`, text: out.join('\n').trimEnd() };
  }
}
