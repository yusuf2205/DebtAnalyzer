import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { loadConfig } from '../config';
import { parse } from '../common/zod';
import type { AuthUser } from '../common/types';
import { AuthService } from './auth.service';
import { sessionCookieName, sessionCookieOptions, trustedCookieName } from './cookie';
import { AllowPasswordChangePending, ClientIp, CurrentUser, Public } from './decorators';

const cfg = loadConfig();
const publicUser = (u: AuthUser) => ({ id: u.id, email: u.email, name: u.name, role: u.role, customRole: u.customRole, permissions: u.permissions, mustChangePassword: u.mustChangePassword, csrfToken: u.csrfToken });

@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService) {}

  @Public()
  @Throttle({ default: { limit: cfg.LOGIN_RATE_LIMIT, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { email, password } = parse(z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) }), body);
    const trusted = (req.cookies as Record<string, string> | undefined)?.[trustedCookieName()] ?? null;
    const r = await this.auth.login(email, password, req.ip ?? null, req.headers['user-agent'] ?? null, trusted);
    if (r.challenge) return { twoFactor: r.challenge };
    res.cookie(sessionCookieName(), r.token, sessionCookieOptions(r.expiresAt));
    return { user: { ...publicUser(r.user), hiddenNav: await this.auth.hiddenNav(r.user) } };
  }

  /** Второй шаг входа: код из Telegram или с почты. remember — «запомнить это устройство» на 30 дней. */
  @Public()
  @Throttle({ default: { limit: cfg.LOGIN_RATE_LIMIT, ttl: 60_000 } })
  @Post('login/code')
  @HttpCode(200)
  async loginCode(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { challengeId, code, remember } = parse(z.object({ challengeId: z.string().uuid(), code: z.string().trim().regex(/^\d{6}$/, 'Код — 6 цифр'), remember: z.boolean().optional() }), body);
    const r = await this.auth.loginWithCode(challengeId, code, req.ip ?? null, req.headers['user-agent'] ?? null);
    res.cookie(sessionCookieName(), r.token, sessionCookieOptions(r.expiresAt));
    if (remember) { const t = await this.auth.trustDevice(r.user.id, req.headers['user-agent'] ?? null); res.cookie(trustedCookieName(), t.token, sessionCookieOptions(t.expiresAt)); }
    return { user: { ...publicUser(r.user), hiddenNav: await this.auth.hiddenNav(r.user) } };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login/resend')
  @HttpCode(200)
  async loginResend(@Body() body: unknown, @Req() req: Request) {
    const { challengeId } = parse(z.object({ challengeId: z.string().uuid() }), body);
    return { twoFactor: await this.auth.resendCode(challengeId, req.ip ?? null) };
  }

  @AllowPasswordChangePending()
  @Get('me')
  async me(@CurrentUser() u: AuthUser) { return { user: { ...publicUser(u), hiddenNav: await this.auth.hiddenNav(u) } }; }

  @AllowPasswordChangePending()
  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentUser() u: AuthUser, @ClientIp() ip: string | null, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(u, ip);
    res.clearCookie(sessionCookieName(), sessionCookieOptions());
  }

  @AllowPasswordChangePending()
  @Post('change-password')
  @HttpCode(204)
  async changePassword(@CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { current, next } = parse(z.object({ current: z.string().min(1).max(200), next: z.string().min(1).max(200) }), body);
    await this.auth.changePassword(u, current, next, ip);
  }
}
