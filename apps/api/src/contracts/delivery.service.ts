import { Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { contractScope, type ScopeUser } from '../common/contract-scope';
import { loadConfig } from '../config';
import { docxText, pdfText, type FileKind } from '../memos/contract-extract';
import { scanDocument, scanToInvoice } from '../memos/doc-scan';
import { contractNoKeys, shownContractNo } from '../memos/memo-format';
import { MemosService, type StoredFile } from '../memos/memos.service';
import { parseInvoice, type Invoice } from '../payments/invoice';
import { PrismaService } from '../prisma/prisma.service';

export type DeliveryCandidate = { id: string; number: string | null; supplier: string; amount: string; currency: string; deliveredAt: Date | null; numberMatch: boolean; paid: boolean };
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.APP_TZ || 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const ru = (d: string) => d.split('-').reverse().join('.');
/** «3000000.50» → «3 000 000,50» (обычные пробелы: пометка уходит и в Telegram, и в Google Таблицу) */
const amt = (v: string) => { const [i, f] = Number(v).toFixed(2).split('.'); return `${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}${f === '00' ? '' : `,${f}`}`; };

/** Поставка по накладной: дата накладной — дата получения товара, файл — в «Документы» договора. */
@Injectable()
export class DeliveryService {
  constructor(private prisma: PrismaService, private audit: AuditService, private memos: MemosService) {}

  /** Текст файла — правилами; фото и сканы — ИИ (если задан ключ). */
  async read(buf: Buffer, kind: FileKind, mime: string): Promise<{ invoice: Invoice | null; warning?: string }> {
    const cfg = loadConfig();
    const ownInn = cfg.OWN_INN || (await this.memos.template()).ownInn || null;
    const text = kind === 'image' ? '' : await (kind === 'pdf' ? pdfText(buf) : docxText(buf)).catch(() => '');
    if (text.trim()) return { invoice: parseInvoice(text, ownInn) };
    const r = await scanDocument(cfg, buf, kind === 'docx' ? 'pdf' : kind, mime, ownInn);
    return { invoice: r.scan ? scanToInvoice(r.scan) : null, warning: r.warning };
  }

  /** Договоры поставщика из накладной, видимые пользователю: сначала по номеру договора, затем оплаченные без отметки поставки. */
  async candidates(u: ScopeUser, inv: Invoice): Promise<DeliveryCandidate[]> {
    const sup = inv.supplierInn ? await this.prisma.supplier.findFirst({ where: { taxId: inv.supplierInn, status: 'ACTIVE' }, select: { id: true } }) : null;
    const keys = new Set(contractNoKeys(inv.contractNumber));
    if (!sup && !keys.size) return [];
    const list = await this.prisma.contract.findMany({
      where: { AND: [{ status: 'ACTIVE' }, sup ? { supplierId: sup.id } : {}, contractScope(u)] },
      select: { id: true, number: true, amount: true, currency: true, deliveredAt: true, supplier: { select: { name: true } }, payments: { where: { status: 'APPROVED', kind: 'PAYMENT' }, select: { id: true }, take: 1 } },
      orderBy: { contractDate: 'desc' }, take: sup ? 200 : 2000,
    });
    const out = list.map((c) => ({ id: c.id, number: c.number, supplier: c.supplier.name, amount: c.amount.toFixed(2), currency: c.currency, deliveredAt: c.deliveredAt, paid: c.payments.length > 0,
      numberMatch: keys.size > 0 && contractNoKeys(c.number).some((k) => keys.has(k)) }))
      .filter((c) => sup || c.numberMatch);   // без поставщика — только совпадение номера договора
    const score = (c: DeliveryCandidate) => (c.numberMatch ? 4 : 0) + (!c.deliveredAt ? 2 : 0) + (c.paid ? 1 : 0);
    return out.sort((a, b) => score(b) - score(a)).slice(0, 8);
  }

  async mark(u: ScopeUser & { email: string }, contractId: string, inv: Invoice, file: StoredFile | null, via: 'web' | 'doc-bot', ip: string | null = null) {
    const c = await this.prisma.contract.findFirst({ where: { AND: [{ id: contractId }, contractScope(u)] }, select: { id: true, number: true, deliveredAt: true, deliveryNote: true, supplier: { select: { name: true } } } });
    if (!c) throw new NotFoundException('Договор не найден');
    const t = today();
    const date = inv.date && inv.date <= t ? inv.date : t;
    const note = [`Накладная${inv.docNo ? ` № ${inv.docNo}` : ''}${inv.date ? ` от ${ru(inv.date)}` : ''}`, inv.amount && `на ${amt(inv.amount)} ${inv.currency}`].filter(Boolean).join(' ').slice(0, 500);
    await this.prisma.contract.update({ where: { id: c.id }, data: { deliveredAt: new Date(`${date}T12:00:00Z`), deliveredById: u.id, deliveryNote: note } });
    await this.audit.log({ userId: u.id, userEmail: u.email, action: 'contract.delivery', entity: 'Contract', entityId: c.id, before: { deliveredAt: c.deliveredAt, note: c.deliveryNote }, after: { delivered: true, date, note }, meta: { via, invoice: { docNo: inv.docNo, date: inv.date, amount: inv.amount, supplierInn: inv.supplierInn } }, ip });
    if (file) await this.memos.attachDocument(c.id, file, null, u.id, u.email, via, ip);
    return { id: c.id, number: shownContractNo(c.number), supplier: c.supplier.name, date, note, wasDelivered: !!c.deliveredAt };
  }
}
