import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, Put, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ROLE_LABELS, ROLES } from '@pf/shared';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { loadConfig } from '../config';
import { DocBotService } from '../memos/doc-bot.service';
import { emailConfigured, sendEmail } from '../notifications/channels';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService, navRoleKey, type SecondFactor } from './auth.service';
import { ClientIp, CurrentUser, RequirePermission } from './decorators';

const POLICY_KEY = 'twoFactorPolicy';
const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const MAX_RESENDS = 3;
const TRUST_DAYS = 30;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
type Channel = 'telegram' | 'email';
type Mode = Channel | 'auto';

/** «yusuf@gmail.com» → «yu***@gmail.com» */
export const maskEmail = (e: string) => { const [a, d] = e.split('@'); return `${a!.slice(0, 2)}***@${d ?? ''}`; };

/**
 * Вход с кодом: после пароля — одноразовый 6-значный код в Telegram (бот документов) или на почту.
 * Включает сам сотрудник («Вход с кодом» на странице «Безопасность») или администратор — обязательным для ролей.
 * Если ни Telegram, ни почта недоступны — вход без кода (с записью в журнал), чтобы не запереть сотрудника.
 */
@Injectable()
export class TwoFactorService implements SecondFactor {
  constructor(private prisma: PrismaService, private audit: AuditService, private bot: DocBotService, auth: AuthService) { auth.useSecondFactor(this); }

  async policy(): Promise<{ required: string[] }> {
    const v = (await this.prisma.appSetting.findUnique({ where: { key: POLICY_KEY } }))?.value as { required?: unknown } | undefined;
    return { required: Array.isArray(v?.required) ? (v!.required as unknown[]).filter((x): x is string => typeof x === 'string') : [] };
  }

  async requiredFor(u: { role: string; customRoleId: string | null }) { return (await this.policy()).required.includes(navRoleKey(u.role, u.customRoleId)); }

  async channels(userId: string) { return { telegram: await this.bot.hasTelegram(userId), email: emailConfigured(loadConfig()) }; }

  private async pick(userId: string, mode: Mode): Promise<Channel[]> {
    const ch = await this.channels(userId);
    const order: Channel[] = mode === 'email' ? ['email', 'telegram'] : ['telegram', 'email'];
    return order.filter((c) => ch[c]);
  }

  private async deliver(user: { id: string; email: string }, channels: Channel[], code: string): Promise<Channel> {
    const text = `🔐 Код для входа на сайт Procurement Finance: ${code}\nДействует ${CODE_MINUTES} минут. Никому не сообщайте код. Если входите не вы — смените пароль.`;
    for (const c of channels) {
      try {
        if (c === 'telegram' ? await this.bot.sendToUser(user.id, text) : (await sendEmail(loadConfig(), user.email, `Код для входа: ${code}`, text), true)) return c;
      } catch { /* следующий способ */ }
    }
    throw new ServiceUnavailableException('Не удалось отправить код входа ни в Telegram, ни на почту. Попробуйте позже или обратитесь к администратору.');
  }

  private hint(c: Channel, email: string) { return c === 'telegram' ? 'Telegram (бот документов)' : maskEmail(email); }

  async challenge(user: { id: string; email: string; role: string; customRoleId: string | null; twoFactor: string | null }, trustedToken: string | null, ip: string | null, userAgent: string | null) {
    const mode: Mode | null = user.twoFactor === 'telegram' || user.twoFactor === 'email' ? user.twoFactor : (await this.requiredFor(user)) ? 'auto' : null;
    if (!mode) return null;
    if (trustedToken) {
      const d = await this.prisma.trustedDevice.findUnique({ where: { tokenHash: sha256(trustedToken) } });
      if (d && d.userId === user.id && d.expiresAt > new Date()) { await this.prisma.trustedDevice.update({ where: { id: d.id }, data: { lastUsedAt: new Date() } }); return null; }
    }
    const channels = await this.pick(user.id, mode);
    if (!channels.length) {
      await this.audit.log({ userId: user.id, userEmail: user.email, action: 'auth.2fa_unavailable', entity: 'User', entityId: user.id, meta: { mode }, ip });
      return null;
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const ch = await this.prisma.loginChallenge.create({ data: { userId: user.id, codeHash: 'pending', channel: channels[0]!, ip, userAgent: userAgent?.slice(0, 300), expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000) } });
    await this.prisma.loginChallenge.update({ where: { id: ch.id }, data: { codeHash: sha256(`${ch.id}:${code}`) } });
    const used = await this.deliver(user, channels, code);
    if (used !== ch.channel) await this.prisma.loginChallenge.update({ where: { id: ch.id }, data: { channel: used } });
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'auth.2fa_sent', entity: 'User', entityId: user.id, meta: { channel: used }, ip });
    return { id: ch.id, channel: used, hint: this.hint(used, user.email) };
  }

  async verify(challengeId: string, code: string, ip: string | null): Promise<string> {
    const ch = await this.prisma.loginChallenge.findUnique({ where: { id: challengeId }, include: { user: { select: { email: true } } } });
    const stale = 'Код устарел — войдите ещё раз (введите почту и пароль)';
    if (!ch || ch.usedAt || ch.expiresAt < new Date() || ch.attempts >= MAX_ATTEMPTS) throw new UnauthorizedException(stale);
    if (sha256(`${ch.id}:${code}`) !== ch.codeHash) {
      const n = ch.attempts + 1;
      await this.prisma.loginChallenge.update({ where: { id: ch.id }, data: { attempts: n } });
      await this.audit.log({ userId: ch.userId, userEmail: ch.user.email, action: 'auth.2fa_failed', entity: 'User', entityId: ch.userId, meta: { attempts: n }, ip });
      throw new UnauthorizedException(n >= MAX_ATTEMPTS ? `Неверный код. Попытки закончились — ${stale.toLowerCase()}` : `Неверный код (осталось попыток: ${MAX_ATTEMPTS - n})`);
    }
    const ok = await this.prisma.loginChallenge.updateMany({ where: { id: ch.id, usedAt: null }, data: { usedAt: new Date() } });
    if (!ok.count) throw new UnauthorizedException(stale);
    return ch.userId;
  }

  async resend(challengeId: string, ip: string | null) {
    const ch = await this.prisma.loginChallenge.findUnique({ where: { id: challengeId }, include: { user: { select: { id: true, email: true } } } });
    if (!ch || ch.usedAt || ch.expiresAt < new Date()) throw new UnauthorizedException('Код устарел — войдите ещё раз (введите почту и пароль)');
    if (ch.resends >= MAX_RESENDS) throw new BadRequestException('Код уже отправлен несколько раз — войдите ещё раз');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const used = await this.deliver(ch.user, [ch.channel as Channel, ...(await this.pick(ch.userId, ch.channel as Channel)).filter((c) => c !== ch.channel)], code);
    await this.prisma.loginChallenge.update({ where: { id: ch.id }, data: { codeHash: sha256(`${ch.id}:${code}`), channel: used, attempts: 0, resends: ch.resends + 1, expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000) } });
    await this.audit.log({ userId: ch.userId, userEmail: ch.user.email, action: 'auth.2fa_sent', entity: 'User', entityId: ch.userId, meta: { channel: used, resend: true }, ip });
    return { id: ch.id, channel: used, hint: this.hint(used, ch.user.email) };
  }

  async trust(userId: string, userAgent: string | null) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + TRUST_DAYS * 86400_000);
    await this.prisma.trustedDevice.create({ data: { userId, tokenHash: sha256(token), userAgent: userAgent?.slice(0, 300), expiresAt } });
    const old = await this.prisma.trustedDevice.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, skip: 10, select: { id: true } });
    if (old.length) await this.prisma.trustedDevice.deleteMany({ where: { id: { in: old.map((d) => d.id) } } });
    return { token, expiresAt };
  }
}

/** Настройки входа с кодом: свои (каждый сотрудник) и обязательность по ролям (администратор). */
@Controller('auth/two-factor')
export class TwoFactorController {
  constructor(private prisma: PrismaService, private audit: AuditService, private tf: TwoFactorService) {}

  @Get()
  async get(@CurrentUser() u: AuthUser) {
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { twoFactor: true, email: true, role: true, customRoleId: true } });
    const devices = await this.prisma.trustedDevice.findMany({ where: { userId: u.id, expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' }, select: { id: true, userAgent: true, createdAt: true, lastUsedAt: true, expiresAt: true } });
    return { mode: me.twoFactor ?? 'off', required: await this.tf.requiredFor(me), channels: await this.tf.channels(u.id), email: maskEmail(me.email), devices };
  }

  @Put()
  async set(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { mode } = parse(z.object({ mode: z.enum(['off', 'telegram', 'email']) }), body);
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { twoFactor: true, role: true, customRoleId: true } });
    const ch = await this.tf.channels(u.id);
    if (mode === 'off' && await this.tf.requiredFor(me)) throw new BadRequestException('Для вашей роли вход с кодом обязателен — можно выбрать только, куда присылать код');
    if (mode === 'telegram' && !ch.telegram) throw new BadRequestException('Сначала подключите Telegram: откройте бот документов и войдите своей почтой и паролем');
    if (mode === 'email' && !ch.email) throw new BadRequestException('Отправка почты на сервере не настроена (SMTP) — выберите Telegram');
    await this.prisma.user.update({ where: { id: u.id }, data: { twoFactor: mode === 'off' ? null : mode } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'auth.2fa_settings', entity: 'User', entityId: u.id, before: { mode: me.twoFactor ?? 'off' }, after: { mode }, ip });
    return { mode };
  }

  /** Забыть все «запомненные» устройства — на каждом снова спросят код. */
  @Delete('devices')
  @HttpCode(204)
  async forget(@CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    const r = await this.prisma.trustedDevice.deleteMany({ where: { userId: u.id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'auth.2fa_forget_devices', entity: 'User', entityId: u.id, meta: { devices: r.count }, ip });
  }

  @Get('policy')
  @RequirePermission('settings.manage')
  async getPolicy() {
    const custom = await this.prisma.customRole.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } });
    return { ...(await this.tf.policy()), roles: [...ROLES.map((r) => ({ key: r, label: ROLE_LABELS[r] })), ...custom.map((c) => ({ key: `custom:${c.id}`, label: c.name }))], email: emailConfigured(loadConfig()) };
  }

  @Put('policy')
  @RequirePermission('settings.manage')
  async setPolicy(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { required } = parse(z.object({ required: z.array(z.string().max(80)).max(50) }), body);
    const before = await this.tf.policy();
    await this.prisma.appSetting.upsert({ where: { key: POLICY_KEY }, create: { key: POLICY_KEY, value: { required } }, update: { value: { required } } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'settings.two_factor_policy', entity: 'AppSetting', entityId: POLICY_KEY, before, after: { required }, ip });
    return { required };
  }
}
