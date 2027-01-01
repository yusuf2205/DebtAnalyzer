import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { Config } from '../config';
import type { Invoice } from '../payments/invoice';
import type { PaymentOrder } from '../payments/payment-order';

/**
 * Фото или скан (PDF без текста): Claude определяет, что это за документ, и читает платёжку или накладную.
 * Договоры читает extractContract (там своя схема). Без ключа ANTHROPIC_API_KEY — null.
 */
export const ScanSchema = z.object({
  docType: z.enum(['contract', 'payment_order', 'invoice', 'other']).describe('contract — договор, спецификация или доп. соглашение; payment_order — платёжное поручение (To\'lov topshiriqnomasi); invoice — накладная, счёт-фактура (ЭСФ, Hisob-faktura), ТТН, Yuk xati; other — другое'),
  docNo: z.string().nullable().describe('Номер документа (платёжки или накладной) без «№»'),
  date: z.string().nullable().describe('Дата документа в формате YYYY-MM-DD'),
  amount: z.string().nullable().describe('Итоговая сумма документа числом с точкой, точно как в документе, с тийинами: «2 301 600,00» → "2301600.00"'),
  currency: z.enum(['UZS', 'USD', 'EUR', 'RUB']).nullable(),
  counterpartyInn: z.string().nullable().describe('Платёжка — ИНН ПОЛУЧАТЕЛЯ денег; накладная — ИНН ПОСТАВЩИКА (продавца, отправителя). 9 цифр, у ИП — ПИНФЛ 14 цифр. Не ИНН нашей компании и не банка'),
  counterpartyName: z.string().nullable().describe('Наименование получателя (платёжка) или поставщика (накладная)'),
  contractNumber: z.string().nullable().describe('Номер договора, на который ссылается документ («по договору № 23/12»), без «№»'),
  contractDate: z.string().nullable().describe('Дата этого договора, YYYY-MM-DD'),
  purpose: z.string().nullable().describe('Платёжка — назначение платежа; накладная — кратко, что поставлено'),
});
export type Scan = z.infer<typeof ScanSchema>;

const PROMPT = `Это фото или скан бухгалтерского документа компании-покупателя (Узбекистан; русский, узбекский — латиница или кириллица).
Определи тип документа и перепиши его данные точно, как в документе. Ничего не придумывай: если поля нет — null.
Суммы — с тийинами, без округления. Даты — YYYY-MM-DD.`;

export async function scanDocument(cfg: Config, buf: Buffer, kind: 'pdf' | 'image', mime: string, ownInn?: string | null): Promise<{ scan: Scan | null; warning?: string }> {
  if (!cfg.ANTHROPIC_API_KEY) return { scan: null, warning: 'Фото и сканы читает ИИ, а на сервере не задан ключ ANTHROPIC_API_KEY.' };
  try {
    const client = new Anthropic({ apiKey: cfg.ANTHROPIC_API_KEY, timeout: 120_000, maxRetries: 2, ...(cfg.NODE_ENV === 'test' && cfg.ANTHROPIC_BASE_URL ? { baseURL: cfg.ANTHROPIC_BASE_URL } : {}) });
    const content: Anthropic.ContentBlockParam[] = [
      kind === 'pdf'
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } }
        : { type: 'image', source: { type: 'base64', media_type: mime === 'image/png' ? 'image/png' : 'image/jpeg', data: buf.toString('base64') } },
      { type: 'text', text: ownInn ? `${PROMPT}\nИНН нашей компании: ${ownInn} — это НЕ контрагент.` : PROMPT },
    ];
    const r = await client.messages.parse({ model: cfg.ANTHROPIC_MODEL, max_tokens: 4000, messages: [{ role: 'user', content }], output_config: { format: zodOutputFormat(ScanSchema) } });
    if (r.stop_reason === 'refusal') throw new Error('модель отказалась обрабатывать документ');
    if (r.stop_reason === 'max_tokens') throw new Error('ответ модели обрезан');
    if (!r.parsed_output) throw new Error('модель вернула данные не по схеме');
    const s = r.parsed_output;
    if (ownInn && s.counterpartyInn === ownInn) s.counterpartyInn = null;
    if (s.counterpartyInn && !/^\d{9}(\d{5})?$/.test(s.counterpartyInn.replace(/\s/g, ''))) s.counterpartyInn = null;
    else if (s.counterpartyInn) s.counterpartyInn = s.counterpartyInn.replace(/\s/g, '');
    if (s.amount) { const v = s.amount.replace(/[\s\u00a0]/g, '').replace(',', '.'); s.amount = /^\d+(\.\d{1,2})?$/.test(v) && Number(v) > 0 ? Number(v).toFixed(2) : null; }
    for (const k of ['date', 'contractDate'] as const) if (s[k] && !/^\d{4}-\d{2}-\d{2}$/.test(s[k]!)) s[k] = null;
    return { scan: s };
  } catch (e) {
    const msg = e instanceof Anthropic.APIError ? `Claude API: ${e.status ?? ''} ${e.message}` : (e as Error).message;
    return { scan: null, warning: `Не удалось прочитать фото (${msg}).` };
  }
}

export const scanToPaymentOrder = (s: Scan): PaymentOrder => ({
  docNo: s.docNo, date: s.date, amount: s.amount, currency: s.currency ?? 'UZS', inns: s.counterpartyInn ? [s.counterpartyInn] : [],
  recipientInn: s.counterpartyInn, recipientName: s.counterpartyName, purpose: s.purpose,
});

export const scanToInvoice = (s: Scan): Invoice => ({
  docNo: s.docNo, date: s.date, amount: s.amount, currency: s.currency ?? 'UZS', supplierInn: s.counterpartyInn, supplierName: s.counterpartyName,
  contractNumber: s.contractNumber, contractDate: s.contractDate,
});
