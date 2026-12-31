import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DocBotService } from './doc-bot.service';
import { fmtAmount, shownContractNo } from './memo-format';
import { MemosService } from './memos.service';

export type RequestEvent = 'approved' | 'rejected' | 'paid';
const HEAD: Record<RequestEvent, string> = {
  approved: '☑️ Заявка по записке {n} согласована',
  rejected: '❌ Заявка по записке {n} отклонена',
  paid: '✅ Заявка по записке {n} оплачена',
};

/**
 * Статус служебной записки — автору в Telegram (бот документов): согласовали, отклонили, отметили оплаченной,
 * подтвердили платёж по договору записки. Менеджеру не нужно спрашивать бухгалтерию или заходить на сайт.
 * Своё действие автору не присылается. Ошибки отправки не мешают самому действию (только в журнал сервера).
 */
@Injectable()
export class MemoNotifyService {
  private log = new Logger('MemoNotify');
  constructor(private prisma: PrismaService, private bot: DocBotService, private memos: MemosService) {}

  /** Записка, в которую входит заявка (сама записка или её строка), и договор этой строки. */
  private async memoOf(requestId: string) {
    const memo = await this.prisma.paymentMemo.findFirst({ where: { OR: [{ requestId }, { lines: { some: { requestId } } }] }, select: { id: true, number: true, status: true, createdById: true, viewToken: true, requestId: true, contractId: true, lines: { where: { requestId }, select: { contractId: true } } } });
    if (!memo || memo.status !== 'ACTIVE') return null;
    const contractId = memo.requestId === requestId ? memo.contractId : memo.lines[0]?.contractId ?? memo.contractId;
    const contract = await this.prisma.contract.findUnique({ where: { id: contractId }, select: { id: true, number: true, supplier: { select: { name: true } } } });
    return contract ? { memo, contract } : null;
  }

  private buttons(viewToken: string, contractId: string) {
    const pdf = this.memos.publicUrl(viewToken), card = this.memos.appUrl(`/contracts/${contractId}`);
    const row = [...(pdf?.startsWith('https://') ? [{ text: '🖨 Записка (PDF)', url: pdf }] : []), ...(card?.startsWith('https://') ? [{ text: '📄 Договор', url: card }] : [])];
    return row.length ? [row] : undefined;
  }

  async requestChanged(requestId: string, event: RequestEvent, actor: { id: string; name: string }, reason?: string | null): Promise<number> {
    try {
      const found = await this.memoOf(requestId);
      if (!found || found.memo.createdById === actor.id) return 0;
      const req = await this.prisma.paymentRequest.findUnique({ where: { id: requestId }, select: { amount: true, currency: true, paidNote: true } });
      if (!req) return 0;
      const { memo, contract } = found;
      const lines = [
        HEAD[event].replace('{n}', memo.number),
        `${contract.supplier.name} · №${shownContractNo(contract.number) || '—'} — ${fmtAmount(req.amount.toString())} ${req.currency}`,
        `${event === 'approved' ? 'Согласовал(а)' : event === 'rejected' ? 'Отклонил(а)' : 'Отметил(а)'}: ${actor.name}`,
      ];
      if (event === 'rejected' && reason) lines.push(`Причина: ${reason}`);
      if (event === 'paid' && req.paidNote) lines.push(`Примечание: ${req.paidNote}`);
      return await this.bot.notifyUser(memo.createdById, lines.join('\n'), this.buttons(memo.viewToken, contract.id));
    } catch (e) { this.log.warn(`заявка ${requestId}: ${(e as Error).message}`); return 0; }
  }

  /** Подтверждён платёж по договору: авторам действующих записок с открытой заявкой по этому договору. */
  async paymentApproved(contractId: string, amount: string, currency: string, actor: { id: string; name: string }): Promise<number> {
    try {
      const reqs = await this.prisma.paymentRequest.findMany({ where: { contractId, status: { in: ['REQUESTED', 'APPROVED'] } }, select: { id: true } });
      const sentTo = new Set<string>();
      let sent = 0;
      for (const r of reqs) {
        const found = await this.memoOf(r.id);
        if (!found || found.memo.createdById === actor.id || sentTo.has(found.memo.createdById)) continue;
        sentTo.add(found.memo.createdById);
        const { memo, contract } = found;
        const text = [`💸 По записке ${memo.number} поступила оплата`, `${contract.supplier.name} · №${shownContractNo(contract.number) || '—'} — оплачено ${fmtAmount(amount)} ${currency}`, `Подтвердил(а): ${actor.name}`].join('\n');
        sent += await this.bot.notifyUser(memo.createdById, text, this.buttons(memo.viewToken, contract.id));
      }
      return sent;
    } catch (e) { this.log.warn(`платёж по договору ${contractId}: ${(e as Error).message}`); return 0; }
  }
}
