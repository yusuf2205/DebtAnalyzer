import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { ClientIp, CurrentUser, RequirePermission } from '../auth/decorators';
import { assertContractVisible } from '../common/contract-scope';
import type { AuthUser } from '../common/types';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Комментарии к договору: короткие заметки сотрудников («поставщик просил перенести на 15-е») с автором и датой.
 * Видят и пишут все, кто видит договор; удаляет автор или тот, у кого есть право удалять договоры (администратор).
 * Удалённый комментарий скрывается, текст остаётся в журнале аудита.
 */
@Controller('contracts/:id/comments')
export class ContractCommentsController {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  private canRemove = (u: AuthUser, authorId: string) => authorId === u.id || u.permissions.includes('contracts.delete');

  @Get()
  @RequirePermission('contracts.view')
  async list(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    await this.visible(u, id);
    const items = await this.prisma.contractComment.findMany({ where: { contractId: id, deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 500, include: { user: { select: { id: true, name: true } } } });
    return { items: items.map((c) => ({ id: c.id, text: c.text, createdAt: c.createdAt, author: c.user, canDelete: this.canRemove(u, c.userId) })) };
  }

  @Post()
  @RequirePermission('contracts.view')
  async add(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { text } = parse(z.object({ text: z.string().trim().min(1, 'Напишите комментарий').max(2000, 'Комментарий не длиннее 2000 символов') }).strict(), body);
    await this.visible(u, id);
    const c = await this.prisma.contractComment.create({ data: { contractId: id, userId: u.id, text }, include: { user: { select: { id: true, name: true } } } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.comment_add', entity: 'Contract', entityId: id, after: { text }, meta: { commentId: c.id }, ip });
    return { id: c.id, text: c.text, createdAt: c.createdAt, author: c.user, canDelete: true };
  }

  @Delete(':commentId')
  @RequirePermission('contracts.view')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string, @Param('commentId', ParseUUIDPipe) commentId: string, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    await this.visible(u, id);
    const c = await this.prisma.contractComment.findFirst({ where: { id: commentId, contractId: id, deletedAt: null } });
    if (!c) throw new NotFoundException('Комментарий не найден');
    if (!this.canRemove(u, c.userId)) throw new ForbiddenException('Удалить можно только свой комментарий');
    await this.prisma.contractComment.update({ where: { id: c.id }, data: { deletedAt: new Date() } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.comment_remove', entity: 'Contract', entityId: id, before: { text: c.text }, meta: { commentId: c.id }, ip });
  }

  private async visible(u: AuthUser, id: string) {
    if (!(await this.prisma.contract.count({ where: { id } }))) throw new NotFoundException('Договор не найден');
    await assertContractVisible(this.prisma, u, id);
  }
}
