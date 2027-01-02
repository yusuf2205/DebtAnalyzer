import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransportFuture, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { loadConfig } from '../config';
import { deviceName } from '../devices/devices.controller';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { sessionCookieName, sessionCookieOptions } from './cookie';
import { ClientIp, CurrentUser, Public } from './decorators';

const TTL_MS = 5 * 60_000;
const MAX_KEYS = 10;
const RP_NAME = 'Procurement Finance';
const finish = z.object({ challengeId: z.string().uuid(), response: z.record(z.string(), z.unknown()) });

/**
 * Вход по отпечатку пальца, Face ID или Windows Hello (WebAuthn, «ключ доступа»). Ключ создаётся на устройстве после
 * обычного входа («Мои устройства» → «Вход по отпечатку»); закрытая часть ключа не покидает телефон или компьютер,
 * на сервере хранится только открытая. Домен ключа — адрес сайта (APP_BASE_URL), поэтому ключ нельзя использовать
 * на поддельном сайте.
 */
@Controller('passkeys')
export class PasskeysController {
  constructor(private prisma: PrismaService, private auth: AuthService, private audit: AuditService) {}

  /** Адрес сайта для проверки: из APP_BASE_URL (рабочий сервер) или из запроса (локальный запуск и тесты). */
  private rp(req: Request) {
    const base = loadConfig().APP_BASE_URL;
    const origin = base ? new URL(base).origin : String(req.headers.origin ?? '');
    if (!/^https?:\/\//.test(origin)) throw new BadRequestException('Не удалось определить адрес сайта');
    return { origin, rpID: new URL(origin).hostname };
  }

  private async challenge(kind: 'register' | 'login', challengeId: string, userId: string | null) {
    const c = await this.prisma.webauthnChallenge.findUnique({ where: { id: challengeId } });
    // одноразовый: удаляем сразу, даже если дальше проверка не пройдёт
    if (c) await this.prisma.webauthnChallenge.deleteMany({ where: { id: c.id } });
    if (!c || c.kind !== kind || c.expiresAt < new Date() || (userId && c.userId !== userId)) throw new BadRequestException('Время подтверждения истекло — попробуйте ещё раз');
    return c.challenge;
  }

  private async newChallenge(kind: 'register' | 'login', challenge: string, userId: string | null) {
    await this.prisma.webauthnChallenge.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    return (await this.prisma.webauthnChallenge.create({ data: { kind, challenge, userId, expiresAt: new Date(Date.now() + TTL_MS) } })).id;
  }

  @Get()
  async list(@CurrentUser() u: AuthUser) {
    const items = await this.prisma.passkey.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'desc' }, select: { id: true, name: true, createdAt: true, lastUsedAt: true } });
    return { items };
  }

  @Post('register/options')
  @HttpCode(200)
  async registerOptions(@CurrentUser() u: AuthUser, @Req() req: Request) {
    const { rpID } = this.rp(req);
    const existing = await this.prisma.passkey.findMany({ where: { userId: u.id }, select: { credentialId: true, transports: true } });
    if (existing.length >= MAX_KEYS) throw new BadRequestException(`Уже ${MAX_KEYS} ключей — удалите ненужные`);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME, rpID, userName: u.email, userDisplayName: u.name, userID: new TextEncoder().encode(u.id), attestationType: 'none',
      excludeCredentials: existing.map((k) => ({ id: k.credentialId, transports: k.transports as AuthenticatorTransportFuture[] })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    return { challengeId: await this.newChallenge('register', options.challenge, u.id), options };
  }

  @Post('register')
  @HttpCode(200)
  async register(@CurrentUser() u: AuthUser, @Body() body: unknown, @Req() req: Request, @ClientIp() ip: string | null) {
    const { challengeId, response } = parse(finish, body);
    const expectedChallenge = await this.challenge('register', challengeId, u.id);
    const { origin, rpID } = this.rp(req);
    let v: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try { v = await verifyRegistrationResponse({ response: response as unknown as RegistrationResponseJSON, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }); }
    catch (e) { throw new BadRequestException(`Ключ не принят: ${(e as Error).message}`); }
    if (!v.verified) throw new BadRequestException('Ключ не подтверждён');
    const c = v.registrationInfo.credential;
    const name = deviceName(req.headers['user-agent'] ?? null);
    const k = await this.prisma.passkey.create({ data: { userId: u.id, credentialId: c.id, publicKey: new Uint8Array(c.publicKey), counter: BigInt(c.counter), transports: c.transports ?? [], name } }).catch((e) => {
      if ((e as { code?: string }).code === 'P2002') throw new BadRequestException('Этот ключ уже добавлен');
      throw e;
    });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'auth.passkey_added', entity: 'Passkey', entityId: k.id, after: { name }, ip });
    return { id: k.id, name: k.name };
  }

  @Delete(':id')
  @HttpCode(200)
  async remove(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string | null) {
    const k = await this.prisma.passkey.findFirst({ where: { id, userId: u.id } });
    if (!k) throw new NotFoundException('Ключ не найден');
    await this.prisma.passkey.delete({ where: { id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'auth.passkey_removed', entity: 'Passkey', entityId: id, before: { name: k.name }, ip });
    return { ok: true };
  }

  @Public()
  @Post('login/options')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async loginOptions(@Req() req: Request) {
    const { rpID } = this.rp(req);
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
    return { challengeId: await this.newChallenge('login', options.challenge, null), options };
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { challengeId, response } = parse(finish, body);
    const expectedChallenge = await this.challenge('login', challengeId, null);
    const credId = typeof response.id === 'string' ? response.id : '';
    const k = credId ? await this.prisma.passkey.findUnique({ where: { credentialId: credId } }) : null;
    if (!k) throw new UnauthorizedException('Этот ключ не найден — войдите по паролю и добавьте вход по отпечатку заново');
    const { origin, rpID } = this.rp(req);
    let v: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      v = await verifyAuthenticationResponse({
        response: response as unknown as AuthenticationResponseJSON, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: k.credentialId, publicKey: new Uint8Array(k.publicKey), counter: Number(k.counter), transports: k.transports as AuthenticatorTransportFuture[] },
      });
    } catch (e) { throw new UnauthorizedException(`Вход не подтверждён: ${(e as Error).message}`); }
    if (!v.verified) throw new UnauthorizedException('Вход не подтверждён');
    await this.prisma.passkey.update({ where: { id: k.id }, data: { counter: BigInt(v.authenticationInfo.newCounter), lastUsedAt: new Date() } });
    const r = await this.auth.loginByPasskey(k.userId, req.ip ?? null, req.headers['user-agent'] ?? null, k.id);
    res.cookie(sessionCookieName(), r.token, sessionCookieOptions(r.expiresAt));
    const u = r.user;
    return { user: { id: u.id, email: u.email, name: u.name, role: u.role, customRole: u.customRole, permissions: u.permissions, mustChangePassword: u.mustChangePassword, csrfToken: u.csrfToken, hiddenNav: await this.auth.hiddenNav(u) } };
  }
}
