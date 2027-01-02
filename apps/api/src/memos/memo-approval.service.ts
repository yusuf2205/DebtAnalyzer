import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { DocBotService } from './doc-bot.service';
import { fmtAmount, shownContractNo } from './memo-format';
import { MemosService } from './memos.service';

const KEY = 'memoApproval';
export const ApprovalSettingsSchema = z.object({
  /** Цепочка включена: заявки записки согласуются только после всех подписей по порядку */
  enabled: z.boolean(),
  steps: z.array(z.object({ title: z.string().trim().min(1).max(120), userId: z.string().uuid().nullable() })).max(6),
}).strict();
export type ApprovalSettings = z.infer<typeof ApprovalSettingsSchema>;

type Actor = { id: string; email: string; name: string; role: string; permissions: readonly string[] };
type Via = 'web' | 'bot' | 'push';
export const STEP_LABEL: Record<string, string> = { WAITING: 'в очереди', PENDING: 'ждёт решения', APPROVED: 'согласовано', REJECTED: 'отклонено' };

/**
 * Электронное согласование служебных записок.
 * • Цепочка включена (настройки записок → «Согласование»): шаги по порядку — «Начальник отдела» → «Директор по закупкам» →
 *   «Финансовый директор»; каждый согласующий получает записку в Telegram с кнопками и видит её на сайте. После последней
 *   подписи заявки записки становятся согласованными и бухгалтерия может оплачивать. Отклонение на любом шаге отклоняет заявки.
 * • Цепочка выключена: записку в Telegram получают все, кто может согласовывать платежи (право «Подтверждение платежей»),
 *   и согласуют или отклоняют заявки записки кнопкой — без захода на сайт.
 */
@Injectable()
export class MemoApprovalService {
  private log = new Logger('MemoApproval');
  constructor(private prisma: PrismaService, private audit: AuditService, private auth: AuthService, private bot: DocBotService, private memos: MemosService) { bot.useApproval(this); }

  async settings(): Promise<ApprovalSettings> {
    const s = await this.prisma.appSetting.findUnique({ where: { key: KEY } });
    const r = ApprovalSettingsSchema.safeParse(s?.value);
    if (r.success) return r.data;
    const t = await this.memos.template();
    return { enabled: false, steps: t.signers.map((x) => ({ title: x.title, userId: null })) };
  }

  async saveSettings(v: ApprovalSettings, u: { id: string; email: string }, ip: string | null) {
    if (v.enabled && (!v.steps.length || v.steps.some((s) => !s.userId))) throw new BadRequestException('Для каждого шага согласования выберите сотрудника');
    const ids = v.steps.map((s) => s.userId).filter(Boolean) as string[];
    if (ids.length) {
      const ok = await this.prisma.user.count({ where: { id: { in: ids }, isActive: true } });
      if (ok !== new Set(ids).size) throw new BadRequestException('Сотрудник не найден или отключён');
    }
    const before = await this.settings();
    await this.prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: v, updatedById: u.id }, update: { value: v, updatedById: u.id } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'memo.approval_settings', entity: 'AppSetting', entityId: KEY, before, after: v, ip });
    return v;
  }

  /** Все заявки записки (строка 1 и добавленные строки). */
  private async requestIds(memoId: string) {
    const m = await this.prisma.paymentMemo.findUnique({ where: { id: memoId }, select: { requestId: true, lines: { select: { requestId: true } } } });
    return m ? ([m.requestId, ...m.lines.map((l) => l.requestId)].filter(Boolean) as string[]) : [];
  }

  /** Новая записка: создаёт шаги цепочки (если включена) и отправляет записку первому согласующему или всем, кто согласует. */
  async start(memoId: string) {
    try {
      const s = await this.settings();
      if (s.enabled && s.steps.length) {
        await this.prisma.memoApproval.createMany({ data: s.steps.map((x, i) => ({ memoId, step: i + 1, title: x.title, status: i === 0 ? 'PENDING' : 'WAITING' })), skipDuplicates: true });
        await this.notifyStep(memoId, 1);
      } else {
        await this.notifyApprovers(memoId);
      }
    } catch (e) { this.log.warn(`записка ${memoId}: ${(e as Error).message}`); }
  }

  /** Есть ли у записки цепочка и пройдена ли она. */
  async chain(memoId: string) {
    const rows = await this.prisma.memoApproval.findMany({ where: { memoId }, orderBy: { step: 'asc' } });
    return { rows, active: rows.length > 0 && !rows.every((r) => r.status === 'APPROVED') && !rows.some((r) => r.status === 'REJECTED') };
  }

  /** Заявку по записке с незавершённой цепочкой нельзя согласовать напрямую. */
  async assertNoChain(requestId: string) {
    const m = await this.prisma.paymentMemo.findFirst({ where: { OR: [{ requestId }, { lines: { some: { requestId } } }] }, select: { id: true, number: true } });
    if (!m) return;
    if ((await this.chain(m.id)).active) throw new ConflictException(`Заявка по служебной записке ${m.number} согласуется по цепочке подписей — решение принимают согласующие записки`);
  }

  /** В записку можно добавлять договоры, пока никто из цепочки не принял решение. */
  async assertCanAppend(memoId: string, number: string) {
    const decided = await this.prisma.memoApproval.count({ where: { memoId, status: { in: ['APPROVED', 'REJECTED'] } } });
    if (decided) throw new BadRequestException(`Записка ${number} уже на согласовании — добавьте договор в новую записку`);
  }

  private async approverOf(step: number): Promise<string | null> {
    return (await this.settings()).steps[step - 1]?.userId ?? null;
  }

  /** Сообщение о записке: что, кому, сколько — одна строка на договор. */
  private async summary(memoId: string) {
    const { rows } = await this.memos.memoRows(memoId);
    const m = await this.prisma.paymentMemo.findUniqueOrThrow({ where: { id: memoId }, select: { number: true, viewToken: true, createdById: true } });
    const author = await this.prisma.user.findUnique({ where: { id: m.createdById }, select: { name: true } });
    const lines = rows.map((r) => `• ${r.contract.supplier.name} · №${shownContractNo(r.contract.number) || '—'} — ${fmtAmount(r.amount.toString())} ${r.currency} (${r.note})`);
    const totals = this.memos.totals(rows).map(([cur, sum]) => `${fmtAmount(sum.toString())} ${cur}`).join(' + ');
    return { number: m.number, author: author?.name ?? '—', createdById: m.createdById, viewToken: m.viewToken, text: `${lines.join('\n')}${rows.length > 1 ? `\nИтого: ${totals}` : ''}` };
  }

  private links(viewToken: string) {
    const pdf = this.memos.publicUrl(viewToken), page = this.memos.appUrl('/memos');
    return [...(pdf?.startsWith('https://') ? [{ text: '🖨 Записка (PDF)', url: pdf }] : []), ...(page?.startsWith('https://') ? [{ text: '🌐 На сайте', url: page }] : [])];
  }

  private async notifyStep(memoId: string, step: number) {
    const userId = await this.approverOf(step);
    if (!userId) return;
    const rows = await this.prisma.memoApproval.findMany({ where: { memoId }, orderBy: { step: 'asc' } });
    const cur = rows.find((r) => r.step === step);
    const s = await this.summary(memoId);
    const done = rows.filter((r) => r.status === 'APPROVED').map((r) => `✓ ${r.title}`);
    const text = [`✍️ Служебная записка ${s.number} на согласование`, `Ваш шаг: ${cur?.title ?? step} (${step} из ${rows.length})`, `Автор: ${s.author}`, s.text, ...(done.length ? ['', ...done] : [])].join('\n');
    const link = this.links(s.viewToken);
    await this.bot.notifyUser(userId, text, [[{ text: '✅ Согласовать', callback_data: `apv:${memoId}` }, { text: '✖ Отклонить', callback_data: `apx:${memoId}` }], ...(link.length ? [link] : [])]);
  }

  /** Без цепочки: всем, кто может согласовывать платежи и подключил Telegram (кроме автора). */
  private async notifyApprovers(memoId: string) {
    const s = await this.summary(memoId);
    // все активные сотрудники (не только с Telegram): уведомление уходит и push, и в колокольчик на сайте
    const links = await this.prisma.user.findMany({ where: { isActive: true, deletedAt: null }, select: { id: true } }).then((us) => us.map((u) => ({ userId: u.id })));
    const text = [`✍️ Служебная записка ${s.number} — нужно согласование`, `Автор: ${s.author}`, s.text].join('\n');
    const link = this.links(s.viewToken);
    for (const uid of new Set(links.map((l) => l.userId))) {
      if (uid === s.createdById) continue;
      const a = await this.auth.userWithPermissions(uid);
      if (!a?.permissions.includes('payments.approve')) continue;
      await this.bot.notifyUser(uid, text, [[{ text: '✅ Согласовать', callback_data: `apv:${memoId}` }, { text: '✖ Отклонить', callback_data: `apx:${memoId}` }], ...(link.length ? [link] : [])]);
    }
  }

  /** Какой шаг сейчас ждёт этого пользователя (или null). */
  async myStep(memoId: string, userId: string) {
    const { rows, active } = await this.chain(memoId);
    if (!active) return null;
    const cur = rows.find((r) => r.status === 'PENDING');
    if (!cur) return null;
    return (await this.approverOf(cur.step)) === userId ? cur : null;
  }

  /**
   * Решение по записке. С цепочкой — решает согласующий текущего шага. Без цепочки — тот, у кого есть право согласовывать
   * платежи: решение сразу применяется ко всем заявкам записки.
   */
  async decide(memoId: string, u: Actor, action: 'approve' | 'reject', reason: string | null, via: Via, ip: string | null = null) {
    const memo = await this.prisma.paymentMemo.findUnique({ where: { id: memoId }, select: { id: true, number: true, status: true, createdById: true } });
    if (!memo) throw new NotFoundException('Записка не найдена');
    if (memo.status !== 'ACTIVE') throw new BadRequestException(`Записка ${memo.number} отменена`);
    if (action === 'reject' && (!reason || reason.trim().length < 3)) throw new BadRequestException('Укажите причину отклонения');
    const { rows } = await this.chain(memoId);
    const reqIds = await this.requestIds(memoId);
    let result: { done: boolean; next: number | null; title: string | null };
    if (rows.length) {
      const cur = rows.find((r) => r.status === 'PENDING');
      if (!cur) throw new BadRequestException(rows.some((r) => r.status === 'REJECTED') ? `Записка ${memo.number} уже отклонена` : `Записка ${memo.number} уже согласована`);
      if ((await this.approverOf(cur.step)) !== u.id) throw new ForbiddenException(`Сейчас записку согласует «${cur.title}» — это не ваш шаг`);
      const last = cur.step === Math.max(...rows.map((r) => r.step));
      await this.prisma.$transaction(async (tx) => {
        const flip = await tx.memoApproval.updateMany({ where: { id: cur.id, status: 'PENDING' }, data: { status: action === 'approve' ? 'APPROVED' : 'REJECTED', decidedById: u.id, decidedAt: new Date(), reason: action === 'reject' ? reason!.trim().slice(0, 500) : null } });
        if (flip.count !== 1) throw new ConflictException('Решение по этому шагу уже принято — обновите страницу');
        if (action === 'approve' && !last) await tx.memoApproval.updateMany({ where: { memoId, step: cur.step + 1, status: 'WAITING' }, data: { status: 'PENDING' } });
        if (action === 'approve' && last) await tx.paymentRequest.updateMany({ where: { id: { in: reqIds }, status: 'REQUESTED' }, data: { status: 'APPROVED', decidedById: u.id, decidedAt: new Date() } });
        if (action === 'reject') await tx.paymentRequest.updateMany({ where: { id: { in: reqIds }, status: { in: ['REQUESTED', 'APPROVED'] } }, data: { status: 'REJECTED', decidedById: u.id, decidedAt: new Date(), rejectReason: `${cur.title}: ${reason!.trim()}`.slice(0, 500) } });
      });
      await this.audit.log({ userId: u.id, userEmail: u.email, action: action === 'approve' ? 'memo.approve_step' : 'memo.reject_step', entity: 'PaymentMemo', entityId: memoId, after: { step: cur.step, title: cur.title, status: action === 'approve' ? 'APPROVED' : 'REJECTED', reason }, meta: { via }, ip });
      result = { done: action === 'reject' || last, next: action === 'approve' && !last ? cur.step + 1 : null, title: cur.title };
    } else {
      if (!u.permissions.includes('payments.approve')) throw new ForbiddenException('Нужно право «Подтверждение и отклонение платежей»');
      if (memo.createdById === u.id && u.role !== 'SUPER_ADMIN') throw new ForbiddenException('Свою записку согласовать нельзя');
      const open = await this.prisma.paymentRequest.count({ where: { id: { in: reqIds }, status: action === 'approve' ? 'REQUESTED' : { in: ['REQUESTED', 'APPROVED'] } } });
      if (!open) throw new BadRequestException(`По записке ${memo.number} решение уже принято`);
      await this.prisma.paymentRequest.updateMany({
        where: { id: { in: reqIds }, status: action === 'approve' ? 'REQUESTED' : { in: ['REQUESTED', 'APPROVED'] } },
        data: action === 'approve' ? { status: 'APPROVED', decidedById: u.id, decidedAt: new Date() } : { status: 'REJECTED', decidedById: u.id, decidedAt: new Date(), rejectReason: reason!.trim().slice(0, 500) },
      });
      result = { done: true, next: null, title: null };
    }
    if (result.done) {
      for (const id of reqIds) await this.audit.log({ userId: u.id, userEmail: u.email, action: action === 'approve' ? 'request.approve' : 'request.reject', entity: 'PaymentRequest', entityId: id, after: { status: action === 'approve' ? 'APPROVED' : 'REJECTED' }, meta: { memoId, via, ...(reason ? { reason } : {}) }, ip });
      await this.notifyAuthor(memoId, action, u, reason, result.title);
    } else if (result.next) await this.notifyStep(memoId, result.next).catch((e) => this.log.warn((e as Error).message));
    return { number: memo.number, ...result };
  }

  private async notifyAuthor(memoId: string, action: 'approve' | 'reject', u: Actor, reason: string | null, title: string | null) {
    try {
      const s = await this.summary(memoId);
      if (s.createdById === u.id) return;
      const head = action === 'approve' ? `☑️ Служебная записка ${s.number} согласована — можно оплачивать` : `❌ Служебная записка ${s.number} отклонена`;
      const text = [head, s.text, `${action === 'approve' ? 'Согласовал(а)' : 'Отклонил(а)'}: ${u.name}${title ? ` (${title})` : ''}`, ...(reason ? [`Причина: ${reason}`] : [])].join('\n');
      const link = this.links(s.viewToken);
      await this.bot.notifyUser(s.createdById, text, link.length ? [link] : undefined);
    } catch (e) { this.log.warn(`автору записки ${memoId}: ${(e as Error).message}`); }
  }

  /** Состояние цепочки для списка записок и печати: шаги, кто согласующий и кто решил. */
  async view(memoIds: string[]) {
    if (!memoIds.length) return new Map<string, { step: number; title: string; status: string; label: string; approver: string | null; decidedBy: string | null; decidedAt: Date | null; reason: string | null }[]>();
    const rows = await this.prisma.memoApproval.findMany({ where: { memoId: { in: memoIds } }, orderBy: [{ memoId: 'asc' }, { step: 'asc' }] });
    const s = await this.settings();
    const uids = [...new Set([...rows.map((r) => r.decidedById), ...s.steps.map((x) => x.userId)].filter(Boolean) as string[])];
    const names = new Map((await this.prisma.user.findMany({ where: { id: { in: uids } }, select: { id: true, name: true } })).map((x) => [x.id, x.name]));
    const out = new Map<string, { step: number; title: string; status: string; label: string; approver: string | null; decidedBy: string | null; decidedAt: Date | null; reason: string | null }[]>();
    for (const r of rows) {
      const list = out.get(r.memoId) ?? [];
      const approverId = s.steps[r.step - 1]?.userId ?? null;
      list.push({ step: r.step, title: r.title, status: r.status, label: STEP_LABEL[r.status] ?? r.status, approver: approverId ? names.get(approverId) ?? null : null, decidedBy: r.decidedById ? names.get(r.decidedById) ?? null : null, decidedAt: r.decidedAt, reason: r.reason });
      out.set(r.memoId, list);
    }
    return out;
  }

  /** Записки, которые ждут решения этого пользователя. */
  async waitingFor(userId: string) {
    const s = await this.settings();
    const steps = s.steps.map((x, i) => (x.userId === userId ? i + 1 : 0)).filter(Boolean);
    if (!steps.length) return [];
    const rows = await this.prisma.memoApproval.findMany({ where: { status: 'PENDING', step: { in: steps }, memo: { status: 'ACTIVE' } }, select: { memoId: true, step: true, title: true }, orderBy: { createdAt: 'asc' }, take: 100 });
    return rows;
  }
}
