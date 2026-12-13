import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ROLE_LABELS, type Role } from '@pf/shared';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';

/** Кто решает заявку: пользователь с правом users.manage (из бота или мини-приложения). */
export interface Approver { id: string; email: string; role: Role; permissions: readonly string[] }
export interface RoleChoice { key: string; label: string }

export const registerSchema = z.object({
  name: z.string().trim().min(5, 'Укажите фамилию и имя полностью').max(120),
  email: z.string().trim().toLowerCase().email('Укажите рабочую почту').max(200),
  phone: z.string().trim().max(40).optional().transform((v) => v || null),
  note: z.string().trim().max(300).optional().transform((v) => v || null),
});

/**
 * Регистрация сотрудников через Telegram: сотрудник сам подаёт заявку в мини-приложении (ФИО, рабочая почта, телефон,
 * отдел), администратор получает её в боте и одобряет с нужной ролью (или отклоняет). При одобрении создаётся
 * пользователь и сразу привязывается этот Telegram; пароль для сайта сотрудник задаёт сам в мини-приложении.
 * Сам себе доступ выдать нельзя: без одобрения человека с правом «Управление пользователями» входа нет.
 */
@Injectable()
export class AccessService {
  constructor(private prisma: PrismaService, private auth: AuthService, private audit: AuditService) {}

  /** Последняя заявка этого Telegram (ожидающая или отклонённая) — для экрана «заявка отправлена». */
  async lastRequest(telegramUserId: string) {
    const r = await this.prisma.accessRequest.findFirst({ where: { telegramUserId: BigInt(telegramUserId), status: { in: ['PENDING', 'REJECTED'] } }, orderBy: { createdAt: 'desc' } });
    return r ? { id: r.id, status: r.status, name: r.name, email: r.email, createdAt: r.createdAt, rejectReason: r.rejectReason } : null;
  }

  async register(tg: { id: string; username: string | null }, body: unknown) {
    const d = parse(registerSchema, body);
    if (await this.prisma.telegramLink.findUnique({ where: { telegramUserId: BigInt(tg.id) } })) throw new ConflictException('Этот Telegram уже подключён — откройте приложение заново');
    const data = { name: d.name, email: d.email, phone: d.phone, note: d.note, username: tg.username, chatId: BigInt(tg.id) };
    const pending = await this.prisma.accessRequest.findFirst({ where: { telegramUserId: BigInt(tg.id), status: 'PENDING' } });
    const r = pending
      ? await this.prisma.accessRequest.update({ where: { id: pending.id }, data })
      : await this.prisma.accessRequest.create({ data: { ...data, telegramUserId: BigInt(tg.id) } });
    await this.audit.log({ userEmail: d.email, action: 'access.request', entity: 'AccessRequest', entityId: r.id, after: { name: d.name, email: d.email, phone: d.phone, note: d.note }, meta: { telegramUserId: tg.id, username: tg.username } });
    return { request: r, updated: !!pending };
  }

  async pending() {
    return this.prisma.accessRequest.findMany({ where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: 100 });
  }

  /**
   * Роли, которые этот администратор может выдать: встроенные (кроме суперадмина — его выдают только на сайте),
   * настраиваемые — только суперадмин (их права может задать лишь он).
   */
  async roleChoices(a: Approver): Promise<RoleChoice[]> {
    const builtIn: Role[] = ['MANAGER', 'FINANCE', 'VIEWER', 'ADMIN'];
    const out: RoleChoice[] = builtIn.map((r) => ({ key: r, label: ROLE_LABELS[r] }));
    if (a.role === 'SUPER_ADMIN') {
      for (const c of await this.prisma.customRole.findMany({ orderBy: { name: 'asc' }, take: 8, select: { id: true, name: true } })) out.push({ key: `custom:${c.id}`, label: c.name });
    }
    return out;
  }

  private assertApprover(a: Approver) {
    if (!a.permissions.includes('users.manage')) throw new ForbiddenException('Одобрять заявки может только тот, у кого есть право «Управление пользователями»');
  }

  async approve(a: Approver, id: string, roleKey: string, ip: string | null = null) {
    this.assertApprover(a);
    const choice = (await this.roleChoices(a)).find((c) => c.key === roleKey);
    if (!choice) throw new BadRequestException('Эту роль выдать нельзя');
    const r = await this.prisma.accessRequest.findUnique({ where: { id } });
    if (!r) throw new NotFoundException('Заявка не найдена');
    if (r.status !== 'PENDING') throw new ConflictException(`Заявка уже обработана (${r.status === 'APPROVED' ? 'одобрена' : r.status === 'REJECTED' ? 'отклонена' : 'отменена'})`);
    if (await this.prisma.user.findUnique({ where: { email: r.email } })) throw new ConflictException(`Пользователь с почтой ${r.email} уже есть. Попросите сотрудника в приложении выбрать «У меня уже есть доступ» и войти своим паролем — или отклоните заявку.`);
    if (await this.prisma.telegramLink.findUnique({ where: { telegramUserId: r.telegramUserId } })) throw new ConflictException('Этот Telegram уже подключён к другому пользователю');
    const custom = choice.key.startsWith('custom:') ? choice.key.slice(7) : null;
    // Пароль для сайта неизвестен никому: сотрудник задаст его сам в мини-приложении (sitePasswordSet=false)
    const passwordHash = await this.auth.hashPassword(randomBytes(32).toString('base64url'));
    const user = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.accessRequest.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'APPROVED', decidedAt: new Date(), decidedById: a.id, roleKey: choice.key } });
      if (claimed.count !== 1) throw new ConflictException('Заявку уже обработал другой администратор');
      const u = await tx.user.create({ data: { email: r.email, name: r.name, role: custom ? 'VIEWER' : (choice.key as Role), customRoleId: custom, passwordHash, sitePasswordSet: false, workPhone: r.phone, memoName: r.name } });
      await tx.telegramLink.create({ data: { telegramUserId: r.telegramUserId, chatId: r.chatId, userId: u.id, username: r.username } });
      await tx.accessRequest.update({ where: { id }, data: { userId: u.id } });
      return u;
    });
    await this.audit.log({ userId: a.id, userEmail: a.email, action: 'user.create', entity: 'User', entityId: user.id, after: { email: user.email, name: user.name, role: choice.label }, meta: { via: 'telegram-access-request', requestId: id }, ip });
    return { request: r, user, roleLabel: choice.label };
  }

  async reject(a: Approver, id: string, reason: string | null, ip: string | null = null) {
    this.assertApprover(a);
    const r = await this.prisma.accessRequest.findUnique({ where: { id } });
    if (!r) throw new NotFoundException('Заявка не найдена');
    const upd = await this.prisma.accessRequest.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'REJECTED', decidedAt: new Date(), decidedById: a.id, rejectReason: reason?.trim().slice(0, 300) || null } });
    if (upd.count !== 1) throw new ConflictException('Заявка уже обработана');
    await this.audit.log({ userId: a.id, userEmail: a.email, action: 'access.reject', entity: 'AccessRequest', entityId: id, meta: { email: r.email, reason }, ip });
    return r;
  }
}
