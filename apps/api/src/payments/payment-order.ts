/**
 * Разбор платёжного поручения (PDF/Word из банк-клиента, текстом): номер, дата, сумма, ИНН получателя, назначение.
 * Форматы банков Узбекистана: «ПЛАТЕЖНОЕ ПОРУЧЕНИЕ № 15», «TO'LOV TOPSHIRIQNOMASI № 15», «Тўлов топшириқномаси».
 */
export interface PaymentOrder {
  docNo: string | null;
  date: string | null;          // YYYY-MM-DD
  amount: string | null;        // «2301600.00»
  currency: 'UZS' | 'USD' | 'EUR' | 'RUB';
  /** ИНН / ПИНФЛ, встреченные в документе (кроме нашего), по порядку; получатель — обычно первый после «Получатель» */
  inns: string[];
  recipientInn: string | null;
  recipientName: string | null;
  purpose: string | null;
}

const HEAD = /(?:плат[её]жное\s+поручение|to['‘’ʻ`]?lov\s+topshiriqnoma(?:si)?|тўлов\s+топшириқнома(?:си)?)/i;

export function looksLikePaymentOrder(text: string) {
  return HEAD.test(text.slice(0, 3000));
}

const money = (s: string) => {
  const t = s.replace(/[\s ]/g, '').replace(/,(\d{2})$/, '.$1').replace(/,/g, '');
  return /^\d+(\.\d{1,2})?$/.test(t) && Number(t) > 0 ? Number(t).toFixed(2) : null;
};

export function parsePaymentOrder(raw: string, ownInn?: string | null): PaymentOrder {
  const text = raw.replace(/ /g, ' ').replace(/[ \t]+/g, ' ');
  const head = HEAD.exec(text);
  const after = head ? text.slice(head.index) : text;
  const docNo = head ? /^[^\n]*?№\s*([\w\-/]+)/.exec(after)?.[1] ?? /^[^\n]*?\s(\d{1,10})\b/.exec(after.slice(head[0].length))?.[1] ?? null : null;
  const d = /(\d{2})[./](\d{2})[./](\d{4})/.exec(after);
  const date = d ? `${d[3]}-${d[2]}-${d[1]}` : null;
  // Сумма: по подписи «Сумма / Summa / Сумма цифрами», иначе самая крупная сумма с копейками
  const NUM = String.raw`(\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,]\d{2})?|\d+(?:[.,]\d{2}))`;
  let amount: string | null = null;
  const lab = new RegExp(String.raw`(?:сумма(?:\s+цифрами)?|summa(?:si)?|суммаси)\s*[:\-]?\s*(?:\n\s*)?${NUM}`, 'i').exec(text);
  if (lab) amount = money(lab[1]!);
  if (!amount) {
    const all = [...text.matchAll(new RegExp(String.raw`(?<![\d.,])${NUM}(?![\d])`, 'g'))].map((m) => money(m[1]!)).filter((x): x is string => !!x && /[.,]/.test(x));
    amount = all.sort((a, b) => Number(b) - Number(a))[0] ?? null;
  }
  const currency = /\b(USD|доллар)/i.test(text) ? 'USD' : /\b(EUR|евро)/i.test(text) ? 'EUR' : /\b(RUB|рубл)/i.test(text) ? 'RUB' : 'UZS';
  const inns = [...new Set([...text.matchAll(/(?<![A-Za-zА-Яа-яЁё])(?:ИНН|СТИР|STIR|INN|ПИНФЛ|JSHSHIR)[^\d\n]{0,25}(\d{9}(?:\d{5})?)(?!\d)/gi)].map((m) => m[1]!))].filter((x) => x !== ownInn);
  // Получатель: блок после «Получатель / Oluvchi / Қабул қилувчи»
  const rec = /(?:получатель|oluvchi|qabul\s+qiluvchi|қабул\s+қилувчи)[^\n]*(?:\n[^\n]*){0,4}/i.exec(text);
  const recInn = rec ? /(?:ИНН|СТИР|STIR|INN|ПИНФЛ|JSHSHIR)[^\d\n]{0,25}(\d{9}(?:\d{5})?)(?!\d)/i.exec(rec[0])?.[1] ?? null : null;
  const recipientInn = recInn && recInn !== ownInn ? recInn : inns[0] ?? null;
  const recName = rec ? /(?:получатель|oluvchi|qabul\s+qiluvchi|қабул\s+қилувчи)\s*(?:наименование)?\s*[:\-]?\s*([^\n]{3,120})/i.exec(rec[0])?.[1]?.replace(/\s*(?:ИНН|СТИР|STIR|INN).*$/i, '').trim() || null : null;
  const purpose = /(?:назначение\s+платежа|to['‘’ʻ`]?lov\s+maqsadi|тўлов\s+мақсади)\s*[:\-]?\s*([^\n]+(?:\n(?![^\n]*(?:подпис|imzo|м\.п\.))[^\n]+){0,2})/i.exec(text)?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 500) ?? null;
  return { docNo, date, amount, currency, inns, recipientInn, recipientName: recName, purpose };
}
