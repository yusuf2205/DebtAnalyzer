import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { z } from 'zod';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { SystemController } from '../system/system.controller';
import { emailConfigured, sendEmail, sendTelegram, telegramConfigured } from './channels';
import { DEFAULT_INCLUDE, DigestService } from './digest.service';
import { DocBotService } from '../memos/doc-bot.service';

const KEY = 'notifications', STATE_KEY = 'notificationsState';

export const settingsSchema = z.object({
  enabled: z.boolean(),
  hour: z.number().int().min(0).max(23),
  weekdaysOnly: z.boolean(),
  leadDays: z.number().int().min(1).max(14),
  telegramChatIds: z.array(z.string().trim().regex(/^(-?\d{3,20}|@[A-Za-z0-9_]{4,64})$/, 'Telegram: числовой chat id или @канал')).max(10),
  emails: z.array(z.string().trim().email('Некорректный адрес почты').max(200)).max(10),
  // новые пункты — со значением по умолчанию: сохранённые раньше настройки остаются действительными
  include: z.object({ overdue: z.boolean(), upcoming: z.boolean(), pending: z.boolean(), plant: z.boolean(), fx: z.boolean(), system: z.boolean(), paid: z.boolean().default(true), requests: z.boolean().default(true), quality: z.boolean().default(true) }),
  alerts: z.boolean(), // немедленные уведомления о проблемах системы (воркер, копии, диск)
  sheetAlerts: z.boolean().default(true), // сразу сообщать об изменениях денег, пришедших из Google Sheets
  securityAlerts: z.boolean().default(true), // блокировки учётных записей и подбор паролей
  botAlerts: z.boolean().default(true), // проблемы системы — ещё и администраторам в бот документов (кто подключил Telegram)
}).strict();
export type NotifySettings = z.infer<typeof settingsSchema>;
export const DEFAULT_SETTINGS: NotifySettings = { enabled: false, hour: 8, weekdaysOnly: false, leadDays: 3, telegramChatIds: [], emails: [], include: DEFAULT_INCLUDE, alerts: true, sheetAlerts: true, securityAlerts: true, botAlerts: true };

interface State { lastDigestDate?: string; lastDigestAt?: string; lastError?: string | null; alertKey?: string; alertAt?: string; restoreReportedAt?: string; securityCheckedAt?: string }

/** Сколько неудачных входов (с момента прошлой проверки, по всем адресам) уже похоже на подбор пароля. */
export const FAILED_LOGIN_ALERT = 10;

/** Предупреждения, о которых стоит сообщить сразу, хотя это ещё не авария: мало места на диске, ошибка синхронизации с таблицей. */
const ALERT_ON_WARN = new Set(['disk', 'google', 'offsite', 'fx-fresh', 'drive-docs', 'snapshot']);

/** Местные дата, час и день недели (1 = пн … 7 = вс) в часовом поясе приложения. */
export function localParts(now: Date, tz: string) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  const wd = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday!) + 1;
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), weekday: wd };
}

@Injectable()
export class NotificationsService {
  private log = new Logger('Notifications');
  constructor(private prisma: PrismaService, private digest: DigestService, private moduleRef: ModuleRef) {}

  async settings(): Promise<NotifySettings> {
    const s = await this.prisma.appSetting.findUnique({ where: { key: KEY } });
    const parsed = settingsSchema.safeParse({ ...DEFAULT_SETTINGS, ...(s?.value as object | undefined) });
    return parsed.success ? parsed.data : DEFAULT_SETTINGS;
  }
  async saveSettings(v: NotifySettings, userId: string) {
    await this.prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: v, updatedById: userId }, update: { value: v, updatedById: userId } });
  }
  async state(): Promise<State> { return ((await this.prisma.appSetting.findUnique({ where: { key: STATE_KEY } }))?.value as State | undefined) ?? {}; }
  private async setState(patch: Partial<State>) {
    const value = { ...(await this.state()), ...patch };
    await this.prisma.appSetting.upsert({ where: { key: STATE_KEY }, create: { key: STATE_KEY, value }, update: { value } });
  }

  channels() { const c = loadConfig(); return { telegram: telegramConfigured(c), email: emailConfigured(c), timezone: c.APP_TIMEZONE }; }

  /** Отправка всем получателям; ошибка одного получателя не мешает остальным. */
  async deliver(s: NotifySettings, subject: string, text: string): Promise<{ sent: number; errors: string[] }> {
    const c = loadConfig();
    let sent = 0; const errors: string[] = [];
    const jobs: Promise<void>[] = [];
    if (telegramConfigured(c)) for (const id of s.telegramChatIds) jobs.push(sendTelegram(c, id, text).then(() => { sent++; }, (e) => { errors.push((e as Error).message); }));
    else if (s.telegramChatIds.length) errors.push('Telegram: не задан TELEGRAM_BOT_TOKEN в окружении сервера');
    if (emailConfigured(c)) for (const to of s.emails) jobs.push(sendEmail(c, to, subject, text).then(() => { sent++; }, (e) => { errors.push((e as Error).message); }));
    else if (s.emails.length) errors.push('Почта: не заданы SMTP_HOST и SMTP_FROM в окружении сервера');
    await Promise.all(jobs);
    if (!s.telegramChatIds.length && !s.emails.length) errors.push('Не указано ни одного получателя');
    return { sent, errors };
  }

  /**
   * Тревога о проблемах системы: обычным получателям и — если включено — администраторам (право «Настройки»), подключившим
   * Telegram к боту документов. Чаты, которые уже есть среди получателей, второй раз не получают.
   */
  async deliverAlert(s: NotifySettings, subject: string, text: string): Promise<{ sent: number; errors: string[] }> {
    const r = s.enabled && s.alerts && (s.telegramChatIds.length || s.emails.length) ? await this.deliver(s, subject, text) : { sent: 0, errors: [] as string[] };
    if (!s.botAlerts) return r;
    try {
      const bot = this.moduleRef.get(DocBotService, { strict: false });
      r.sent += await bot.notifyAdmins(text, new Set(s.telegramChatIds));
    } catch (e) { r.errors.push(`бот документов: ${(e as Error).message}`); }
    return r;
  }

  async sendDigest(s?: NotifySettings) {
    const cfg = s ?? (await this.settings());
    const c = loadConfig();
    const d = await this.digest.build(cfg.leadDays);
    const { subject, text } = this.digest.render(d, cfg.include, c.APP_BASE_URL);
    const r = await this.deliver(cfg, subject, text);
    await this.setState({ lastError: r.errors.length ? r.errors.join('; ') : null, ...(r.sent ? { lastDigestAt: new Date().toISOString() } : {}) });
    return { ...r, subject, text };
  }

  /** Вызывается воркером каждые 10 минут: ежедневная сводка в заданный час и немедленные уведомления о проблемах системы. */
  async tick(now = new Date()) {
    const s = await this.settings();
    // Тревоги в бот документов работают и без включённой сводки (получателей настраивать не нужно)
    if (!s.enabled && !s.botAlerts) return { digest: false, alert: false };
    const c = loadConfig();
    const lp = localParts(now, c.APP_TIMEZONE);
    const st = await this.state();
    let digestSent = false, alertSent = false;

    if (s.enabled && lp.hour >= s.hour && st.lastDigestDate !== lp.date && (!s.weekdaysOnly || lp.weekday <= 5)) {
      const r = await this.sendDigest(s);
      if (r.sent > 0) { await this.setState({ lastDigestDate: lp.date }); digestSent = true; }
      else this.log.warn(`Сводка не отправлена: ${r.errors.join('; ')}`);
    }

    if (s.enabled && s.securityAlerts) await this.securityWatch(s, now).catch((e) => this.log.warn(`Проверка входов: ${(e as Error).message}`));

    if ((s.enabled && s.alerts) || s.botAlerts) {
      const sysCtl = this.moduleRef.get(SystemController, { strict: false });
      const sys = await sysCtl.status();
      const bad = sys.checks.filter((x) => x.status === 'error' || (x.status === 'warn' && ALERT_ON_WARN.has(x.id)));
      const key = bad.map((x) => x.id).sort().join(',');
      const st2 = await this.state();
      const stale = !st2.alertAt || now.getTime() - new Date(st2.alertAt).getTime() > 24 * 3600_000; // напоминаем раз в сутки, пока проблема не устранена
      if (key && (key !== (st2.alertKey ?? '') || stale)) {
        const text = `🛠 Procurement Finance: проблемы системы\n${bad.map((x) => `• ${x.title}: ${x.detail}`).join('\n')}${c.APP_BASE_URL ? `\n${c.APP_BASE_URL}` : ''}`;
        const r = await this.deliverAlert(s, 'Procurement Finance: проблемы системы', text);
        if (r.sent > 0) { await this.setState({ alertKey: key, alertAt: now.toISOString() }); alertSent = true; }
      } else if (!key && st2.alertKey) {
        const r = await this.deliverAlert(s, 'Procurement Finance: проблемы устранены', '✓ Procurement Finance: проблемы системы устранены — всё снова работает.');
        if (r.sent > 0) await this.setState({ alertKey: '', alertAt: undefined });
      }

      // Результат еженедельной проверки восстановления копии — сообщаем каждый раз (и успех: так видно, что копии живые)
      const restore = (await sysCtl.backupInfo(c.BACKUP_DIR).catch(() => null))?.restoreTest;
      const st3 = await this.state();
      if (restore?.at && restore.at !== st3.restoreReportedAt) {
        const text = restore.ok
          ? `✓ Резервная копия проверена: восстанавливается полностью.\n${restore.detail ?? ''}`
          : `⚠ Проверка восстановления резервной копии НЕ ПРОШЛА.\n${restore.detail ?? ''}\nОткройте «Система» в приложении.`;
        const r = await this.deliverAlert(s, 'Procurement Finance: проверка резервной копии', text);
        if (r.sent > 0) await this.setState({ restoreReportedAt: restore.at });
      }
    }
    return { digest: digestSent, alert: alertSent };
  }

  /**
   * Страница входа открыта в интернет: сообщаем о блокировках учётных записей (5 неверных паролей подряд) и о массовых
   * неудачных попытках входа (в том числе на несуществующие адреса — признак подбора). Источник — журнал аудита.
   */
  async securityWatch(s: NotifySettings, now = new Date()) {
    const st = await this.state();
    // первая проверка — только последние 10 минут, чтобы не присылать давнюю историю
    const since = st.securityCheckedAt ? new Date(st.securityCheckedAt) : new Date(now.getTime() - 10 * 60_000);
    const rows = await this.prisma.auditLog.findMany({
      where: { action: { in: ['auth.login_failed', 'auth.locked'] }, at: { gt: since, lte: now } },
      select: { action: true, userEmail: true, ip: true, at: true }, orderBy: { at: 'asc' }, take: 5000,
    });
    const locks = rows.filter((r) => r.action === 'auth.locked');
    const failed = rows.filter((r) => r.action === 'auth.login_failed');
    if (!locks.length && failed.length < FAILED_LOGIN_ALERT) { await this.setState({ securityCheckedAt: now.toISOString() }); return { sent: false }; }
    const c = loadConfig();
    const ips = [...new Set(failed.map((r) => r.ip ?? '—'))];
    const emails = [...new Set(failed.map((r) => r.userEmail ?? '—'))];
    const lines = [
      `🔐 Procurement Finance: неудачные попытки входа`,
      ...locks.map((r) => `• Заблокирована на 15 мин: ${r.userEmail} (IP ${r.ip ?? '—'})`),
      `• Неудачных попыток: ${failed.length} — адресов почты: ${emails.length}, IP: ${ips.length}${ips.length <= 5 ? ` (${ips.join(', ')})` : ''}`,
      emails.length <= 8 ? `• Почта: ${emails.join(', ')}` : `• Почта: ${emails.slice(0, 8).join(', ')} и ещё ${emails.length - 8}`,
      `Если это не вы и не сотрудники — смените пароли этих учётных записей («Пользователи» → «Сбросить пароль»).`,
      ...(c.APP_BASE_URL ? [`${c.APP_BASE_URL}/users`] : []),
    ];
    const r = await this.deliver(s, 'Procurement Finance: неудачные попытки входа', lines.join('\n'));
    // при сбое отправки не сдвигаем отметку — повторим в следующий раз
    if (r.sent > 0) await this.setState({ securityCheckedAt: now.toISOString() });
    else this.log.warn(`Тревога о входах не отправлена: ${r.errors.join('; ')}`);
    return { sent: r.sent > 0, locks: locks.length, failed: failed.length };
  }

  /** Сразу после синхронизации: изменения денег, пришедшие из таблицы (оплата, сумма, валюта, новые и удалённые строки). */
  async sheetMoneyChanged(sourceName: string, items: { supplier: string | null; contractNo: string | null; field: string | null; from: string | null; to: string | null; kind: string; note: string | null }[]) {
    if (!items.length) return;
    const s = await this.settings();
    if (!s.enabled || !s.sheetAlerts) return;
    const c = loadConfig();
    const line = (x: (typeof items)[number]) => {
      const who = [x.supplier, x.contractNo].filter(Boolean).join(' · ') || 'договор';
      if (x.kind === 'ROW_ADDED') return `• Новая строка: ${who} — ${x.to ?? ''}`;
      if (x.kind === 'ROW_REMOVED') return `• Строка удалена: ${who}`;
      const warn = x.note?.startsWith('ВНИМАНИЕ') || x.note?.startsWith('НЕ применено') ? `\n  ⚠ ${x.note}` : '';
      return `• ${who}: ${x.field} ${x.from ?? '—'} → ${x.to ?? '—'}${warn}`;
    };
    const more = items.length > 15 ? `\n… и ещё ${items.length - 15}` : '';
    const link = c.APP_BASE_URL ? `\n${c.APP_BASE_URL}/sheet-changes` : '';
    const text = `📄 Изменения в Google Sheets («${sourceName}»): ${items.length}\n${items.slice(0, 15).map(line).join('\n')}${more}${link}`;
    const r = await this.deliver(s, 'Procurement Finance: изменения в Google Sheets', text);
    if (r.errors.length) this.log.warn(`Уведомление об изменениях таблицы: ${r.errors.join('; ')}`);
  }
}
