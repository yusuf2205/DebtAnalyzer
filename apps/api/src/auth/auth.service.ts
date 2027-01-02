import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, OnApplicationBootstrap, UnauthorizedException } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import { createHash, randomBytes } from 'node:crypto';
import { effectivePermissions, NON_ASSIGNABLE_PERMISSIONS, PERMISSIONS, ROLE_PERMISSIONS, type Permission, type Role } from '@pf/shared';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/types';
import { loadConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';

/** Скрытые пункты меню по ролям — AppSetting navHidden: { "MANAGER": ["/bank", …], "custom:<id>": […] }. */
export const NAV_HIDDEN_KEY = 'navHidden';
export const navRoleKey = (role: string, customRoleId: string | null) => (customRoleId ? `custom:${customRoleId}` : role);

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
// Страница входа открыта в интернет (без Cloudflare Access): пароль — главная защита. От подбора дополнительно:
// блокировка на 15 мин после 5 неудач, лимит запросов на вход, тревога в Telegram (см. SecurityWatch).
export const MIN_PASSWORD = 8;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Пароли, которые подбирают первыми (сравнение без учёта регистра). */
const COMMON = new Set([
  'password', 'password1', 'passw0rd', 'qwerty123', 'qwertyui', 'qwerty12', 'qwertyuiop', 'iloveyou', 'admin123', 'administrator',
  'welcome1', 'letmein1', 'abc12345', 'abcd1234', '1q2w3e4r', '1qaz2wsx', 'zaq12wsx', 'qazwsxedc', 'asdfghjk', 'zxcvbnm1',
  'parol123', 'пароль123', 'йцукенгш', 'finance1', 'finance123', 'procurement', 'toppro123',
]);

/** Причина, по которой пароль слабый, или null. email — чтобы пароль не совпадал с адресом. */
export function passwordWeakness(pw: string, email?: string): string | null {
  if (pw.length < MIN_PASSWORD) return `Пароль должен содержать не менее ${MIN_PASSWORD} символов`;
  const low = pw.toLowerCase();
  if (new Set(low).size <= 2) return 'Пароль слишком простой: почти все символы одинаковые';
  // последовательности вида 12345678, 87654321, abcdefgh
  const codes = [...low].map((c) => c.codePointAt(0)!);
  const step = codes[1]! - codes[0]!;
  if (Math.abs(step) === 1 && codes.every((c, i) => i === 0 || c - codes[i - 1]! === step)) return 'Пароль слишком простой: последовательность символов';
  if (COMMON.has(low) || /^(.{1,4})\1+$/.test(low)) return 'Этот пароль слишком распространён — выберите другой';
  const local = email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && low.includes(local)) return 'Пароль не должен содержать ваш адрес почты';
  return null;
}

export function checkPasswordPolicy(pw: string, email?: string) {
  const w = passwordWeakness(pw, email);
  if (w) throw new BadRequestException(w);
}

/** Второй шаг входа: null — код не нужен (выключен или устройство запомнено). */
export interface SecondFactor {
  challenge(user: { id: string; email: string; role: string; customRoleId: string | null; twoFactor: string | null }, trustedToken: string | null, ip: string | null, userAgent: string | null): Promise<{ id: string; channel: 'telegram' | 'email'; hint: string } | null>;
  verify(challengeId: string, code: string, ip: string | null): Promise<string>;
  resend(challengeId: string, ip: string | null): Promise<{ id: string; channel: 'telegram' | 'email'; hint: string }>;
  trust(userId: string, userAgent: string | null): Promise<{ token: string; expiresAt: Date }>;
}

@Injectable()
export class AuthService implements OnApplicationBootstrap {
  private log = new Logger('Auth');
  private cfg = loadConfig();
  // Хеш для выравнивания времени ответа, когда пользователь не найден (защита от перебора email по таймингу).
  private dummyHash?: Promise<string>;

  constructor(private prisma: PrismaService, private audit: AuditService) {}

  hashPassword(pw: string) { return hash(pw); }

  async onApplicationBootstrap() {
    if ((await this.prisma.user.count()) > 0) return;
    const { INITIAL_ADMIN_EMAIL: email, INITIAL_ADMIN_PASSWORD: pw } = this.cfg;
    if (!email || !pw) { this.log.warn('Пользователей нет, а INITIAL_ADMIN_EMAIL/INITIAL_ADMIN_PASSWORD не заданы — вход невозможен.'); return; }
    const u = await this.prisma.user.create({ data: { email: email.toLowerCase(), name: 'Администратор', role: 'SUPER_ADMIN', passwordHash: await this.hashPassword(pw), mustChangePassword: true } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'user.bootstrap', entity: 'User', entityId: u.id, after: { email: u.email, role: u.role } });
    this.log.log(`Создан начальный SUPER_ADMIN ${u.email} (смена пароля обязательна при первом входе)`);
  }

  /** Второй шаг входа (код в Telegram / на почту) — регистрирует TwoFactorService (он в модуле приложения, рядом с ботом). */
  private second?: SecondFactor;
  useSecondFactor(s: SecondFactor) { this.second = s; }

  /**
   * Вход по паролю. Если для пользователя включён вход с кодом (и устройство не «запомнено») — сессии ещё нет:
   * возвращается challenge, сессия создаётся после кода (loginWithCode).
   */
  async login(emailRaw: string, password: string, ip: string | null, userAgent: string | null, trustedToken: string | null = null) {
    const user = await this.verifyCredentials(emailRaw, password, ip);
    const challenge = this.second ? await this.second.challenge(user, trustedToken, ip, userAgent) : null;
    if (challenge) return { challenge } as const;
    return { ...(await this.startSession(user.id, ip, userAgent, { via: 'password' })), challenge: null } as const;
  }

  async loginWithCode(challengeId: string, code: string, ip: string | null, userAgent: string | null) {
    if (!this.second) throw new UnauthorizedException('Вход с кодом недоступен');
    const userId = await this.second.verify(challengeId, code, ip);
    return this.startSession(userId, ip, userAgent, { via: 'password+code' });
  }

  /** Вход на компьютере по QR-коду: вход разрешил этот сотрудник на своём устройстве, где он уже вошёл. */
  loginByDevice(userId: string, ip: string | null, userAgent: string | null, linkId: string) {
    return this.startSession(userId, ip, userAgent, { via: 'qr', linkId });
  }

  /** Вход по отпечатку / Face ID / Windows Hello: ключ устройства проверен (он заменяет и пароль, и код подтверждения). */
  loginByPasskey(userId: string, ip: string | null, userAgent: string | null, passkeyId: string) {
    return this.startSession(userId, ip, userAgent, { via: 'passkey', passkeyId });
  }

  resendCode(challengeId: string, ip: string | null) {
    if (!this.second) throw new UnauthorizedException('Вход с кодом недоступен');
    return this.second.resend(challengeId, ip);
  }

  trustDevice(userId: string, userAgent: string | null) {
    if (!this.second) throw new UnauthorizedException('Вход с кодом недоступен');
    return this.second.trust(userId, userAgent);
  }

  private async startSession(userId: string, ip: string | null, userAgent: string | null, meta: Record<string, unknown>) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { customRole: true } });
    if (!user.isActive || user.deletedAt) throw new UnauthorizedException('Пользователь отключён');
    const { token, csrfToken, session } = await this.newSession(user.id, ip, userAgent, this.cfg.SESSION_TTL_HOURS);
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'auth.login', entity: 'Session', entityId: session.id, meta, ip });
    return { token, expiresAt: session.expiresAt, user: await this.toAuthUser(user, session.id, csrfToken) };
  }

  /**
   * Проверка почты и пароля (без сессии): те же правила, что при входе на сайт — блокировка после неудачных попыток,
   * журнал, слабый пароль → обязательная смена. Используется и для привязки Telegram из мини-приложения.
   */
  async verifyCredentials(emailRaw: string, password: string, ip: string | null) {
    const email = emailRaw.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email }, include: { customRole: true } });
    if (!user || !user.isActive) {
      this.dummyHash ??= hash('dummy-password-for-timing');
      await verify(await this.dummyHash, password).catch(() => false);
      await this.audit.log({ userEmail: email, action: 'auth.login_failed', entity: 'User', meta: { reason: user ? 'inactive' : 'unknown' }, ip });
      throw new UnauthorizedException('Неверный email или пароль');
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new HttpException('Учётная запись временно заблокирована из-за неудачных попыток входа. Повторите позже.', HttpStatus.LOCKED);
    }
    const ok = await verify(user.passwordHash, password).catch(() => false);
    if (!ok) {
      const failed = user.failedLogins + 1;
      const locked = failed >= MAX_FAILED;
      await this.prisma.user.update({ where: { id: user.id }, data: { failedLogins: failed, lockedUntil: locked ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null } });
      await this.audit.log({ userId: user.id, userEmail: email, action: 'auth.login_failed', entity: 'User', entityId: user.id, meta: { failed }, ip });
      if (locked) await this.audit.log({ userId: user.id, userEmail: email, action: 'auth.locked', entity: 'User', entityId: user.id, meta: { failed, minutes: LOCK_MINUTES }, ip });
      throw new UnauthorizedException('Неверный email или пароль');
    }
    // Пароль, заданный до ужесточения правил (короче 8 символов, простой), — обязательная смена при этом входе.
    // Открытый пароль известен только здесь, поэтому проверяем при входе, а не по базе.
    const weak = !user.mustChangePassword && passwordWeakness(password, user.email) !== null;
    if (weak) await this.audit.log({ userId: user.id, userEmail: email, action: 'auth.weak_password', entity: 'User', entityId: user.id, ip });
    await this.prisma.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null, ...(weak ? { mustChangePassword: true } : {}) } });
    if (weak) user.mustChangePassword = true;
    return user;
  }

  private async newSession(userId: string, ip: string | null, userAgent: string | null, hours: number) {
    const token = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(24).toString('base64url');
    const session = await this.prisma.session.create({
      data: { userId, tokenHash: sha256(token), csrfToken, ip, userAgent: userAgent?.slice(0, 300), expiresAt: new Date(Date.now() + hours * 3600_000) },
    });
    return { token, csrfToken, session };
  }

  /**
   * Вход в мини-приложение Telegram: подпись initData уже проверена (TgAppController), пользователь найден по привязке Telegram.
   * Сессия короче обычной (12 ч) — мини-приложение каждый раз входит заново по подписи Telegram.
   */
  async loginTelegram(userId: string, telegramUserId: string, ip: string | null, userAgent: string | null) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, include: { customRole: true } });
    if (!user || !user.isActive) throw new UnauthorizedException('Пользователь отключён');
    const { token, csrfToken, session } = await this.newSession(user.id, ip, userAgent, Math.min(12, this.cfg.SESSION_TTL_HOURS));
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'auth.login', entity: 'Session', entityId: session.id, meta: { via: 'telegram-mini-app', telegramUserId }, ip });
    return { token, expiresAt: session.expiresAt, user: await this.toAuthUser(user, session.id, csrfToken) };
  }

  /** Действующие права встроенной роли: переопределение из БД (если SUPER_ADMIN его задал) или стандартный набор. SUPER_ADMIN всегда имеет всё. */
  async rolePermissions(role: Role): Promise<readonly Permission[]> {
    if (role === 'SUPER_ADMIN') return ROLE_PERMISSIONS.SUPER_ADMIN;
    const o = await this.prisma.roleOverride.findUnique({ where: { role } });
    return o ? PERMISSIONS.filter((p) => o.permissions.includes(p) && !NON_ASSIGNABLE_PERMISSIONS.includes(p)) : ROLE_PERMISSIONS[role];
  }

  /** Пункты меню, скрытые для роли пользователя (только вид меню; доступ определяют права). SUPER_ADMIN видит всё. */
  async hiddenNav(u: { role: string; customRole: { id: string } | null }): Promise<string[]> {
    if (!u.customRole && u.role === 'SUPER_ADMIN') return [];
    const row = await this.prisma.appSetting.findUnique({ where: { key: NAV_HIDDEN_KEY } });
    const map = (row?.value ?? {}) as Record<string, unknown>;
    const v = map[navRoleKey(u.role, u.customRole?.id ?? null)];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  }

  /** Действующий пользователь и его права (для входа не через браузер, например из Telegram-бота). null — нет или отключён. */
  async userWithPermissions(userId: string) {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, include: { customRole: true } });
    if (!u || !u.isActive) return null;
    const permissions = effectivePermissions(u.customRole ? PERMISSIONS.filter((p) => u.customRole!.permissions.includes(p) && !NON_ASSIGNABLE_PERMISSIONS.includes(p)) : await this.rolePermissions(u.role as Role));
    return { id: u.id, email: u.email, name: u.name, role: u.role as Role, permissions };
  }

  private async toAuthUser(u: { id: string; email: string; name: string; role: string; customRole?: { id: string; name: string; permissions: string[] } | null; mustChangePassword: boolean }, sessionId: string, csrfToken: string): Promise<AuthUser> {
    const role = u.role as Role;
    // Только права, известные системе: устаревшее/неизвестное право из БД не даёт доступа
    const permissions = effectivePermissions(u.customRole ? PERMISSIONS.filter((p) => u.customRole!.permissions.includes(p) && !NON_ASSIGNABLE_PERMISSIONS.includes(p)) : await this.rolePermissions(role));
    return { id: u.id, email: u.email, name: u.name, role, customRole: u.customRole ? { id: u.customRole.id, name: u.customRole.name } : null, permissions, mustChangePassword: u.mustChangePassword, sessionId, csrfToken };
  }

  async validate(token: string): Promise<AuthUser | null> {
    const s = await this.prisma.session.findUnique({ where: { tokenHash: sha256(token) }, include: { user: { include: { customRole: true } } } });
    if (!s || s.revokedAt || s.expiresAt < new Date() || !s.user.isActive) return null;
    // «Мои устройства»: когда устройство было в сети (не чаще раза в 5 минут — без лишней записи на каждый запрос)
    if (!s.lastSeenAt || Date.now() - s.lastSeenAt.getTime() > 5 * 60_000) {
      await this.prisma.session.updateMany({ where: { id: s.id }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
    }
    return await this.toAuthUser(s.user, s.id, s.csrfToken);
  }

  async logout(user: AuthUser, ip: string | null) {
    await this.prisma.session.update({ where: { id: user.sessionId }, data: { revokedAt: new Date() } });
    await this.prisma.pushSubscription.deleteMany({ where: { sessionId: user.sessionId } });   // вышли — уведомления сюда больше не идут
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'auth.logout', entity: 'Session', entityId: user.sessionId, ip });
  }

  async changePassword(user: AuthUser, current: string, next: string, ip: string | null) {
    const u = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!(await verify(u.passwordHash, current).catch(() => false))) throw new ForbiddenException('Текущий пароль указан неверно');
    checkPasswordPolicy(next, u.email);
    if (current === next) throw new BadRequestException('Новый пароль должен отличаться от текущего');
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: u.id }, data: { passwordHash: await this.hashPassword(next), mustChangePassword: false } }),
      this.prisma.session.updateMany({ where: { userId: u.id, id: { not: user.sessionId }, revokedAt: null }, data: { revokedAt: new Date() } }),
      this.prisma.pushSubscription.deleteMany({ where: { userId: u.id, OR: [{ sessionId: null }, { sessionId: { not: user.sessionId } }] } }),
    ]);
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'auth.password_changed', entity: 'User', entityId: u.id, ip });
  }

  /**
   * Пароль для сайта у сотрудника, зарегистрированного через Telegram: задаётся один раз в мини-приложении (текущего пароля
   * у него нет — его никто не знает). Дальше пароль меняется обычным способом, с текущим паролем.
   */
  async setFirstSitePassword(user: AuthUser, next: string, ip: string | null) {
    const u = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (u.sitePasswordSet) throw new ForbiddenException('Пароль для сайта уже задан — сменить его можно на сайте (нужен текущий пароль)');
    checkPasswordPolicy(next, u.email);
    const r = await this.prisma.user.updateMany({ where: { id: u.id, sitePasswordSet: false }, data: { passwordHash: await this.hashPassword(next), sitePasswordSet: true, mustChangePassword: false } });
    if (r.count !== 1) throw new ForbiddenException('Пароль для сайта уже задан');
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'auth.site_password_set', entity: 'User', entityId: u.id, meta: { via: 'telegram-mini-app' }, ip });
  }

  async purgeExpired() {
    const r = await this.prisma.session.deleteMany({ where: { OR: [{ expiresAt: { lt: new Date() } }, { revokedAt: { lt: new Date(Date.now() - 7 * 86400_000) } }] } });
    return r.count;
  }
}
