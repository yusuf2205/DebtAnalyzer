/**
 * Разбор накладной / счёт-фактуры (ЭСФ) / ТТН текстом: номер, дата, поставщик (ИНН), договор, сумма.
 * Дата накладной — дата поставки товара («Товар получен»).
 * Форматы: «НАКЛАДНАЯ № 15», «СЧЁТ-ФАКТУРА № 15», «ТОВАРНО-ТРАНСПОРТНАЯ НАКЛАДНАЯ», «HISOB-FAKTURA», «YUK XATI», «ЮК ХАТИ».
 */
export interface Invoice {
  docNo: string | null;
  date: string | null;            // YYYY-MM-DD
  amount: string | null;
  currency: 'UZS' | 'USD' | 'EUR' | 'RUB';
  supplierInn: string | null;
  supplierName: string | null;
  contractNumber: string | null;
  contractDate: string | null;
}

const HEAD = /(?:(?:товарно[\s-]*транспортная\s+)?накладная|сч[её]т[\s-]*фактура(?:[\s-]*накладная)?|hisob[\s-]*faktura|ҳисоб[\s-]*фактура|yuk\s+xati|юк\s+хати|\bТТН\b)/i;

/** Заголовок в начале документа (в тексте договора «счёт-фактура» встречается в условиях оплаты — там не считаем). */
export function looksLikeInvoice(text: string) {
  return HEAD.test(text.slice(0, 600));
}

const money = (s: string) => {
  const t = s.replace(/[\s\u00a0]/g, '').replace(/,(\d{2})$/, '.$1').replace(/,/g, '');
  return /^\d+(\.\d{1,2})?$/.test(t) && Number(t) > 0 ? Number(t).toFixed(2) : null;
};
const iso = (d: string) => { const m = /(\d{2})[./](\d{2})[./](\d{4})/.exec(d); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
const INN = /(?:ИНН|СТИР|STIR|INN|ПИНФЛ|JSHSHIR)[^\d\n]{0,25}(\d{9}(?:\d{5})?)(?!\d)/i;

export function parseInvoice(raw: string, ownInn?: string | null): Invoice {
  const text = raw.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ');
  const head = HEAD.exec(text);
  const after = head ? text.slice(head.index) : text;
  const docNo = head ? /^[^\n]*?(?:№|N)\s*([\w\-/]+)/.exec(after)?.[1] ?? null : null;
  const d = /(\d{2})[./](\d{2})[./](\d{4})/.exec(after);
  const date = d ? `${d[3]}-${d[2]}-${d[1]}` : null;
  // Договор: «к договору № 23/12 от 23.12.2026», «Shartnoma № 23/12 sana 23.12.2026», «Договор: 23/12 от …»
  const k = /(?:договор[уа]?|контракт[уа]?|shartnoma(?:ga)?|шартнома(?:га)?)\s*(?:поставки\s*)?(?:№|N|#|:)?\s*([\w\-/.]*\d[\w\-/.]*)(?:[^\n\d]{0,12}(\d{2}[./]\d{2}[./]\d{4}))?/i.exec(text);
  const contractNumber = k?.[1]?.replace(/[.,]+$/, '') ?? null;
  const contractDate = k?.[2] ? iso(k[2]) : null;
  // Поставщик: блок «Поставщик / Продавец / Грузоотправитель / Sotuvchi / Yetkazib beruvchi»
  const blk = /(?:поставщик|продавец|грузоотправитель|отправитель|sotuvchi|yetkazib\s+beruvchi|етказиб\s+берувчи|сотувчи)[^\n]*(?:\n[^\n]*){0,4}/i.exec(text);
  const blkInn = blk ? INN.exec(blk[0])?.[1] ?? null : null;
  const inns = [...text.matchAll(new RegExp(INN.source, 'gi'))].map((m) => m[1]!).filter((x) => x !== ownInn);
  const supplierInn = blkInn && blkInn !== ownInn ? blkInn : inns[0] ?? null;
  const supplierName = blk ? /(?:поставщик|продавец|грузоотправитель|отправитель|sotuvchi|yetkazib\s+beruvchi|етказиб\s+берувчи|сотувчи)\s*(?:наименование)?\s*[:\-]?\s*([^\n]{3,120})/i.exec(blk[0])?.[1]?.replace(/\s*(?:ИНН|СТИР|STIR|INN).*$/i, '').trim() || null : null;
  // Сумма: «Всего к оплате / Итого / Jami / Жами», иначе самая крупная сумма с копейками
  const NUM = String.raw`(\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,]\d{2})?|\d+(?:[.,]\d{2}))`;
  let amount: string | null = null;
  const lab = [...text.matchAll(new RegExp(String.raw`(?:всего\s+к\s+оплате|итого(?:\s+с\s+ндс)?|всего|jami|жами|umumiy\s+summa)[^\d\n]{0,30}${NUM}`, 'gi'))].map((m) => money(m[1]!)).filter(Boolean) as string[];
  if (lab.length) amount = lab.sort((a, b) => Number(b) - Number(a))[0]!;
  if (!amount) {
    const all = [...text.matchAll(new RegExp(String.raw`(?<![\d.,])${NUM}(?![\d])`, 'g'))].map((m) => money(m[1]!)).filter((x): x is string => !!x && /[.,]/.test(x));
    amount = all.sort((a, b) => Number(b) - Number(a))[0] ?? null;
  }
  const currency = /\b(USD|доллар)/i.test(text) ? 'USD' : /\b(EUR|евро)/i.test(text) ? 'EUR' : /\b(RUB|рубл)/i.test(text) ? 'RUB' : 'UZS';
  return { docNo, date, amount, currency, supplierInn, supplierName, contractNumber, contractDate };
}
