import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import JSZip from 'jszip';
import { z } from 'zod';
import type { Config } from '../config';
import { contractNoRe, specOf } from './memo-format';
import { parseItems } from './items-extract';

/** Что удалось прочитать из файла договора. Все поля необязательны: пользователь подтверждает их в боте. */
export const ExtractedSchema = z.object({
  contractNumber: z.string().nullable().describe('Номер договора/контракта как в документе, без «№» (например «1241Ш»)'),
  contractDate: z.string().nullable().describe('Дата договора в формате YYYY-MM-DD'),
  supplierName: z.string().nullable().describe('Наименование поставщика/продавца/исполнителя (НЕ покупателя), с организационной формой, например ООО "FERRUM METALL GROUP"'),
  supplierInn: z.string().nullable().describe('ИНН поставщика (9 цифр; у ИП — ПИНФЛ 14 цифр), не покупателя'),
  amount: z.string().nullable().describe('Общая сумма договора числом без пробелов, точка — разделитель дробной части, например "249210000.00"'),
  currency: z.enum(['UZS', 'USD', 'EUR', 'RUB']).nullable().describe('Валюта суммы договора; сум = UZS'),
  orderNo: z.string().nullable().describe('Номер заказа или проекта, если указан в договоре'),
  goods: z.string().nullable().describe('Кратко: что поставляется (до 100 символов)'),
  specNo: z.string().nullable().describe('Если документ — спецификация или приложение к договору: номер спецификации/приложения (например «30»), иначе null'),
  specDate: z.string().nullable().describe('Дата спецификации/приложения в формате YYYY-MM-DD, если указана; иначе null'),
  amendmentNo: z.string().nullable().describe('Если документ — дополнительное соглашение (доп. соглашение, қўшимча келишув): его номер (например «2»; без номера — «б/н»), иначе null'),
  amendmentDate: z.string().nullable().describe('Дата дополнительного соглашения в формате YYYY-MM-DD, если указана; иначе null'),
  amountDelta: z.string().nullable().describe('Только для доп. соглашения, где указано лишь изменение суммы («увеличить на 20 000 000»): изменение числом со знаком, например "20000000.00" или "-5000000.00"; иначе null'),
  paymentTerms: z.array(z.object({
    percent: z.number().describe('Процент от суммы договора для этого этапа'),
    label: z.string().nullable().describe('Кратко: когда платится этап, например «предоплата», «после поставки»'),
  })).describe('График оплаты по порядку этапов; пустой массив, если не указан'),
  items: z.array(z.object({
    name: z.string().describe('Наименование товара, как в таблице'),
    unit: z.string().nullable().describe('Единица измерения: шт, кг, м, м3, компл…'),
    qty: z.string().nullable().describe('Количество числом, точка — дробная часть'),
    price: z.string().describe('Цена за единицу числом, точно как в таблице (с тийинами), например "450000.00"'),
    amount: z.string().nullable().describe('Сумма строки (количество × цена) числом'),
  })).describe('Строки таблицы товаров (спецификации) по порядку; пустой массив, если таблицы с ценами нет'),
});
/** Реквизиты поставщика из блока «Юридические адреса и реквизиты сторон» в конце договора (чего нет — null). */
export interface Requisites { name: string | null; inn: string | null; mfo: string | null; account: string | null; bank: string | null; address: string | null; phone: string | null }
export type Extracted = z.infer<typeof ExtractedSchema> & { supplierInns?: string[]; requisites?: Requisites | null };
export interface ExtractResult { data: Extracted; method: 'ai' | 'text' | 'none'; warning?: string; /** номер взят из имени файла */ fromFilename?: boolean }

export type FileKind = 'pdf' | 'docx' | 'image';
export const EMPTY: Extracted = { contractNumber: null, contractDate: null, supplierName: null, supplierInn: null, amount: null, currency: null, orderNo: null, goods: null, specNo: null, specDate: null, amendmentNo: null, amendmentDate: null, amountDelta: null, paymentTerms: [], items: [] };

// unpdf распространяется только как ES-модуль; tsc (commonjs) превратил бы import() в require — вызываем нативный import.
const esmImport = new Function('s', 'return import(s)') as <T>(s: string) => Promise<T>;

export async function docxText(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file('word/document.xml')?.async('string');
  if (!xml) return '';
  return xml
    .replace(/<w:tab\/>/g, '\t').replace(/<\/w:p>/g, '\n').replace(/<w:br\/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

export async function pdfText(buf: Buffer): Promise<string> {
  type Unpdf = {
    getDocumentProxy(data: Uint8Array): Promise<unknown>;
    extractText(pdf: unknown, o: { mergePages: true }): Promise<{ text: string }>;
  };
  const { extractText, getDocumentProxy } = await esmImport<Unpdf>('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { text } = await extractText(pdf, { mergePages: true });
  return text;
}

const MONTHS: Record<string, string> = { январ: '01', феврал: '02', март: '03', апрел: '04', ма: '05', июн: '06', июл: '07', август: '08', сентябр: '09', октябр: '10', ноябр: '11', декабр: '12' };

/** Разбор текста договора без ИИ: номер, дата, ИНН, сумма, валюта, график в процентах. Лучшее, что можно сделать правилами. */
export function parseContractText(raw: string, ownInn?: string | null): Extracted {
  const text = raw.replace(/ /g, ' ').replace(/[ \t]+/g, ' ');
  const out: Extracted = { ...EMPTY, paymentTerms: [], items: [] };
  const num = contractNoRe(60).exec(text);
  if (num) out.contractNumber = num[1]!.replace(/[-_/]+$/, '').replace(/\s+/g, ' ');
  const near = num ? text.slice(num.index, num.index + 200) : text.slice(0, 600);
  const d1 = /(\d{2})[./](\d{2})[./](\d{4})/.exec(near);
  const d2 = /[«"]?\s*(\d{1,2})\s*[»"]?\s+([а-яё]+)\s+(\d{4})/i.exec(near);
  if (d1) out.contractDate = `${d1[3]}-${d1[2]}-${d1[1]}`;
  else if (d2) {
    const mk = Object.keys(MONTHS).find((k) => d2[2]!.toLowerCase().startsWith(k));
    if (mk) out.contractDate = `${d2[3]}-${MONTHS[mk]}-${d2[1]!.padStart(2, '0')}`;
  }
  out.supplierName = parseSupplier(text);
  // ИНН бывает записан группами: «ИНН: 308 824 313»
  // ИНН по-узбекски — СТИР (STIR)
  // У ИП вместо ИНН — ПИНФЛ (JSHSHIR) из 14 цифр
  let inns = [...new Set([...text.matchAll(/(?<![A-Za-zА-Яа-яЁё])(?:ИНН|СТИР|STIR|INN|ПИНФЛ|JSHSHIR|ЖШШИР)[:\s№]*(\d{3} ?\d{3} ?\d{3}(?: ?\d{5})?)(?!\d)/gi)].map((m) => m[1]!.replace(/ /g, '')))].filter((x) => x !== ownInn);
  // Протокол подписания ЭДО: «Поставщик <название>» и следующей строкой «ИНН <номер>» — это точно поставщик
  const proto = /(?:^|\n)\s*Поставщик[ \t]+[^\n]+\n\s*(?:ИНН|ПИНФЛ)[:\s]*(\d{9}(?:\d{5})?)(?!\d)/.exec(text)?.[1];
  if (proto && proto !== ownInn) inns = [proto, ...inns.filter((x) => x !== proto)];
  out.supplierInns = inns;
  if (inns.length === 1 || (proto && proto !== ownInn)) out.supplierInn = inns[0]!;
  // Самое надёжное — реквизиты поставщика в конце договора: название и ИНН (ПИНФЛ у ИП — 14 цифр) берём оттуда
  const req = parseRequisites(text, ownInn);
  out.requisites = req;
  if (req?.name && !sameName(req.name, out.supplierName)) out.supplierName = req.name;
  if (req?.inn) { out.supplierInn = req.inn; out.supplierInns = [req.inn, ...inns.filter((x) => x !== req.inn)]; }
  const found = findAmount(text);
  if (found) out.amount = found.amount;
  const sumAt = found?.at ?? -1;
  const SUM = /(?:^|[^а-яё])(?:сум(?:ов)?|сўм)(?![а-яё])|uzs/;
  const tail = sumAt >= 0 ? text.slice(sumAt, sumAt + 1800).toLowerCase() : text.toLowerCase();
  out.currency = /долл|usd|\$/.test(tail) ? 'USD' : /евро|eur|€/.test(tail) ? 'EUR' : /рос[а-яё]*\s+руб|rub|₽/.test(tail) ? 'RUB' : SUM.test(tail) ? 'UZS' : null;
  if (!out.currency && out.amount && SUM.test(text.toLowerCase())) out.currency = 'UZS';
  // График: проценты рядом со словами об оплате, в порядке появления; принимаем, только если в сумме 100 %
  const pay = /(порядок|условия)\s+(оплаты|расчет|расчёт)/i.exec(text);
  const zone = pay ? text.slice(pay.index, pay.index + 2500) : text;
  const terms: { percent: number; label: string | null }[] = [];
  // Хвост после процента — до следующего процента/запятой (просмотр вперёд, чтобы не «съесть» соседний этап)
  for (const m of zone.matchAll(/(\d{1,3}(?:[.,]\d{1,2})?)\s*%(?=([^.\n;%]{0,80}))/g)) {
    const p = Number(m[1]!.replace(',', '.'));
    const after = m[2]!.split(',')[0]!, ctx = zone.slice(Math.max(0, m.index! - 30), m.index!) + after;
    if (p > 0 && p <= 100 && /оплат|предоплат|аванс|перечисл|платеж|платёж/i.test(ctx)) {
      const lbl = /предоплат|аванс/i.test(after) ? 'предоплата' : /отгрузк|поставк|получени/i.test(after) ? 'после поставки' : null;
      if (!terms.some((t) => t.percent === p && t.label === lbl)) terms.push({ percent: p, label: lbl });
    }
  }
  const total = terms.reduce((a, t) => a + t.percent, 0);
  if (terms.length && Math.abs(total - 100) < 0.01) out.paymentTerms = terms;
  out.goods = parseGoods(text);
  out.items = parseItems(text);
  const sp = docSpec(text);
  if (sp) { out.specNo = sp.no; out.specDate = sp.date; }
  const am = docAmendment(text);
  if (am) {
    out.amendmentNo = am.no; out.amendmentDate = am.date; out.amountDelta = am.delta;
    if (am.delta && out.amount && Number(out.amount) === Math.abs(Number(am.delta))) out.amount = null;   // это изменение, а не новая сумма
  }
  return out;
}

const RU_MONTHS = ['январ', 'феврал', 'март', 'апрел', 'ма', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'];
/**
 * Документ — дополнительное соглашение: заголовок «ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 2 от 10.01.2027 к Договору № 1520»
 * (узб.: «Қўшимча келишув», «Qo'shimcha kelishuv») в начале текста. Номер, дата и — если сумма только меняется
 * («увеличить сумму на 20 000 000») — изменение со знаком. Упоминание в тексте договора («изменения оформляются доп. соглашением») не считается.
 */
export function docAmendment(text: string): { no: string; date: string | null; delta: string | null } | null {
  const head = text.slice(0, 600);
  const m = /(?:дополнительн(?:ое|ого)\s+соглашени[еяю]|доп\.?\s*соглашени[еяю]|қўшимча\s+келишув|qo['ʻ’‘ʼ`]?shimcha\s+kelishuv)[ \t]*(?:№[ \t]*([0-9A-Za-zА-Яа-яЁё][0-9A-Za-zА-Яа-яЁё\-/]{0,14}))?([^\n]{0,80})/i.exec(head);
  if (!m) return null;
  // перед заголовком — не больше пары коротких строк (город, дата), иначе это фраза внутри договора
  if (head.slice(0, m.index).split('\n').filter((l) => l.trim()).length > 3) return null;
  let date: string | null = null;
  const tail = m[2] ?? '';
  const d = /(?:от|dan)?\s*(\d{1,2})[./](\d{1,2})[./](\d{4})/i.exec(tail.split(/\s+к\s+|\s+ga\s+/i)[0]!);
  if (d) date = `${d[3]}-${d[2]!.padStart(2, '0')}-${d[1]!.padStart(2, '0')}`;
  else {
    const w = /(?:от\s*)?[«"]?(\d{1,2})[»"]?\s+(январ|феврал|март|апрел|ма[яй]|июн|июл|август|сентябр|октябр|ноябр|декабр)[а-яё]*\s+(\d{4})/i.exec(tail.split(/\s+к\s+/i)[0]!);
    const mi = w ? RU_MONTHS.findIndex((k) => w[2]!.toLowerCase().startsWith(k)) : -1;
    if (w && mi >= 0) date = `${w[3]}-${String(mi + 1).padStart(2, '0')}-${w[1]!.padStart(2, '0')}`;
  }
  let delta: string | null = null;
  const ch = /(увелич|уменьш)[а-яё]*[^.\n]{0,80}?\s+на\s+(\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,-]\d{2}(?!\d))?|\d{4,}(?:[.,-]\d{2}(?!\d))?)/i.exec(text);
  if (ch && /сумм|стоимост|цен/i.test(ch[0])) {
    const v = Number(ch[2]!.replace(/[ \u00a0]/g, '').replace(/[,-](\d{2})$/, '.$1'));
    if (Number.isFinite(v) && v > 0) delta = `${/уменьш/i.test(ch[1]!) ? '-' : ''}${v.toFixed(2)}`;
  }
  return { no: m[1] ?? 'б/н', date, delta };
}

// ───────── Сумма договора ─────────
/** Деньги цифрами: «43 008 000-00», «10 799 999.62», «38 400 000,00», «17000000». Не «00» и не «62» (это тийины). */
const MONEY_RE = /\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,-]\d{2}(?!\d))?|\d{4,}(?:[.,-]\d{2}(?!\d))?/g;
const moneyNorm = (s: string) => s.replace(/[ \u00a0]/g, '').replace(/[,-](\d{2})$/, '.$1');

const NUM_WORDS: Record<string, number> = {
  ноль: 0, один: 1, одна: 1, одно: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10,
  одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17, восемнадцать: 18, девятнадцать: 19,
  двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60, семьдесят: 70, восемьдесят: 80, девяносто: 90,
  сто: 100, двести: 200, триста: 300, четыреста: 400, пятьсот: 500, шестьсот: 600, семьсот: 700, восемьсот: 800, девятьсот: 900,
  // узбекский (кириллица и латиница)
  бир: 1, икки: 2, уч: 3, тўрт: 4, турт: 4, беш: 5, олти: 6, етти: 7, саккиз: 8, тўққиз: 9, туккиз: 9, ўн: 10, ун: 10, йигирма: 20, ўттиз: 30, уттиз: 30,
  қирқ: 40, кирк: 40, эллик: 50, олтмиш: 60, етмиш: 70, саксон: 80, тўқсон: 90, туксон: 90,
  bir: 1, ikki: 2, uch: 3, "to'rt": 4, tort: 4, besh: 5, olti: 6, yetti: 7, sakkiz: 8, "to'qqiz": 9, "o'n": 10, on: 10, yigirma: 20, "o'ttiz": 30,
  qirq: 40, ellik: 50, oltmish: 60, yetmish: 70, sakson: 80, "to'qson": 90,
};
const HUNDRED = new Set(['юз', 'yuz']);
const SCALES: [RegExp, number][] = [[/^(?:тысяч[аиь]?|минг|ming)$/, 1e3], [/^(?:миллион(?:а|ов)?|million|milliondan)$/, 1e6], [/^(?:миллиард(?:а|ов)?|milliard)$/, 1e9]];

/**
 * Сумма прописью: «Сорок три миллиона восемь тысяч сум 00 тийин» → 43008000; «…девяносто девять сум 62 тийин» → 10799999.62;
 * «Ўн етти миллион сўм» → 17000000. Читается с начала строки до первого слова, которое не число. null — если прописи нет.
 */
export function wordsToAmount(text: string): string | null {
  const words = text.toLowerCase().replace(/[ʻʼ’‘`]/g, "'").split(/[\s,]+/).filter(Boolean);
  let total = 0, cur = 0, n = 0, i = 0;
  for (; i < words.length; i++) {
    const w = words[i]!.replace(/^[(«"]+|[).»":;]+$/g, '');
    if (w in NUM_WORDS) { cur += NUM_WORDS[w]!; n++; continue; }
    if (HUNDRED.has(w)) { cur = (cur || 1) * 100; n++; continue; }
    const sc = SCALES.find(([re]) => re.test(w));
    if (sc) { total += (cur || 1) * sc[1]; cur = 0; n++; continue; }
    break;
  }
  if (!n) return null;
  total += cur;
  // «… сум 62 тийин» / «so'm 00 tiyin»
  const rest = words.slice(i, i + 4).join(' ');
  const t = /^(?:сум|сўм|сумов|суммы|so'm|som|uzs)?\s*(\d{1,2})\s*(?:тийин|тиын|tiyin)/.exec(rest);
  const cents = t ? Number(t[1]) : 0;
  return cents ? `${total}.${String(cents).padStart(2, '0')}` : String(total);
}

/**
 * Сумма договора. По надёжности:
 * 1) после «Общая сумма договора / Сумма договора / Шартноманинг умумий суммаси (миқдори, қиймати)»: число в скобках «(10 799 999.62)»,
 *    затем сумма прописью, затем первое число, похожее на деньги (не тийины «00»/«62» и не НДС после «в т.ч.»);
 * 2) «Общая сумма спецификации/поставки»; 3) последнее число строки «ИТОГО / Всего / Жами / Jami».
 * Если сумма у слов «сумма договора» явно меньше «Итого» (взялась часть), берётся «Итого».
 */
export function findAmount(text: string): { amount: string; at: number } | null {
  const lineTotal = (): { amount: string; at: number } | null => {
    for (const m of text.matchAll(/(?:^|\n)\s*(?:итого|всего|жами|jami)(?:\s+(?:к\s+оплате|по\s+договору|с\s+ндс))?\s*:?([^\n]*)/gi)) {
      const last = [...m[1]!.matchAll(MONEY_RE)].pop();
      if (last) return { amount: moneyNorm(last[0]), at: Math.max(0, m.index! - 1500) };
    }
    return null;
  };
  const kw = /(?:общая\s+)?(?:сумма|стоимость)\s+(?:настоящего\s+)?(?:договора|контракта)|(?:шартнома(?:нинг)?|shartnoma(?:ning)?)\s+(?:умумий\s+|umumiy\s+)?(?:суммаси|миқдори|микдори|қиймати|киймати|summasi|miqdori|qiymati)/gi;
  const total = lineTotal();
  for (const m of text.matchAll(kw)) {
    // окно до конца предложения/абзаца (сумма прописью бывает в две строки)
    let win = text.slice(m.index! + m[0].length, m.index! + m[0].length + 400);
    win = win.split(/\n\s*\d+(?:\.\d+)*\.?\s|\n\s*\n/)[0]!;
    const vat = win.search(/в\s+т\.\s*ч\.?|в\s+том\s+числе|включая\s+ндс|шу\s+жумладан|ққс\s+билан|ндс\s*[:\-]/i);
    const main = vat > 0 ? win.slice(0, vat) : win;
    const paren = /\(\s*(\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,-]\d{2})?|\d{4,}(?:[.,-]\d{2})?)\s*\)/.exec(win);
    const lead = main.replace(/^[\s:–—-]*(?:составляет|составит|равна|равняется|определяется\s+в\s+размере|в\s+размере|ташкил\s+этади|tashkil\s+etadi)?[\s:–—-]*/i, '');
    const words = wordsToAmount(lead);
    const digits = [...main.matchAll(MONEY_RE)][0];
    const v = paren ? moneyNorm(paren[1]!) : words && Number(words) > 0 ? words : digits ? moneyNorm(digits[0]) : null;
    if (!v || !(Number(v) > 0)) continue;
    if (total && Number(v) < Number(total.amount) / 50) return total;   // взялось что-то мелкое — верим «Итого»
    return { amount: v, at: m.index! };
  }
  const spec = /общая\s+сумма\s+(?:спецификации|поставки|заказа)[^0-9\n]{0,80}(\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,-]\d{2})?|\d{4,}(?:[.,-]\d{2})?)/i.exec(text);
  if (spec) return { amount: moneyNorm(spec[1]!), at: spec.index };
  return total ?? wordsLine(text);
}

/**
 * Сумма прописью отдельной строкой: «Двенадцать миллионов сорок тысяч сум 00 тийин с НДС.» — так бывает в PDF из ЭДО,
 * где строки идут вперемешку и «Общая сумма:» оторвана от суммы. Если то же число есть в тексте цифрами (строка «Итого»
 * таблицы) — берём его, с тийинами.
 */
function wordsLine(text: string): { amount: string; at: number } | null {
  for (const m of text.matchAll(/^[ \t]*(\p{L}[^\n]*?(?:сум|сўм|so'm|сумов)(?!\p{L})[^\n]*)$/gimu)) {
    const v = wordsToAmount(m[1]!);
    if (!v || !(Number(v) >= 1000)) continue;
    const digits = [...text.matchAll(MONEY_RE)].map((d) => moneyNorm(d[0])).find((d) => Number(d) === Number(v));
    return { amount: digits ?? v, at: m.index! };
  }
  return null;
}

// OK/ОК — оилавий корхона (семейное предприятие), XT/ХТ — хусусий тадбиркор, АТ/AT — акциядорлик тижорат банки/жамияти
const FORMS = 'ООО|ОАО|АО|ЧП|ИП|МЧЖ|ХК|OOO|LLC|JV|MChJ|MCHJ|XK|QK|AJ|АЖ|ЧФ|XF|YaTT|ЯТТ|OK|ОК|XT|ХТ|AT|АТ|ҚК|УК';
/** Слова-роли: «ПОСТАВЩИК», «Покупатель», «Сотувчи»… — это не название фирмы. */
const ROLE_NAME = /^\s*(?:поставщик|покупатель|продавец|заказчик|исполнитель|подрядчик|сторона|стороны|получатель|грузополучатель|сотувчи|харидор|буюртмачи|етказиб\s+берувчи|бажарувчи|ижрочи|мижоз|sotuvchi|xaridor|buyurtmachi|yetkazib\s+beruvchi|bajaruvchi|ijrochi|mijoz|supplier|buyer|seller)\s*$/i;
const SUPPLIER_ROLE = /поставщик|продавец|исполнител|сотувчи|етказиб\s+берувчи|бажарувчи|ижрочи|sotuvchi|yetkazib\s+beruvchi|bajaruvchi|ijrochi|supplier|seller/i;
const BUYER_ROLE = /покупател|заказчик|харидор|буюртмачи|мижоз|xaridor|buyurtmachi|mijoz|buyer/i;

/**
 * Поставщик (продавец). По порядку надёжности:
 * 1) сторона «…, именуемое в дальнейшем «Поставщик»» / узб. «… (кейинги ўринларда «Сотувчи» деб юритилади)»;
 * 2) подпись/реквизиты «ПОСТАВЩИК: ООО "…"»;
 * 3) первая организация, кроме нашей (NURA) и тех, кто назван покупателем.
 * Форма бывает до и после названия; слова-роли («ПОСТАВЩИК» в кавычках) названием не считаются.
 */
export function parseSupplier(text: string): string | null {
  const org = new RegExp(`(?:СП\\s+)?(?:${FORMS})[ \\t]*[«"“]([^»"”\\n]{2,80})[»"”]|[«"“]([^»"”\\n]{2,80})[»"”][ \\t]*(?:${FORMS})(?![A-Za-zА-Яа-яЁё])(?:\\s+Qk)?`, 'g');
  const tidy = (m: RegExpMatchArray) => m[0]!.trim().replace(/[«“]/g, '"').replace(/[»”]/g, '"');
  const all = [...text.matchAll(org)];
  // Банк в реквизитах («Банк: … "КАПИТАЛБАНК" АТ») — не сторона договора
  const onBankLine = (m: RegExpMatchArray) => /банк|bank/i.test(m[1] ?? m[2] ?? '') || /(?:^|\s)(?:банк|bank)[а-яa-z]*\s*:/i.test(text.slice(text.lastIndexOf('\n', m.index!) + 1, m.index!));
  const orgs = all.filter((m) => !/NURA/i.test(m[0]) && !ROLE_NAME.test(m[1] ?? m[2] ?? '') && !onBankLine(m));
  const party = /([^\n]{0,200}?)\s*,?\s*\(?\s*именуем[а-яё]*\s+(?:в\s+дальнейшем\s+)?[–—-]?\s*[«"“]?\s*(?:поставщик|продавец|исполнитель|подрядчик)/i.exec(text);
  if (party) {
    const m = [...party[1]!.matchAll(org)].filter((x) => !ROLE_NAME.test(x[1] ?? x[2] ?? '')).pop();
    if (m && !/NURA/i.test(m[0])) return tidy(m);
    // ИП / физлицо без формы и кавычек: «TESTOV ALI VALIYEVICH (именуемое в дальнейшем – Исполнитель)»
    const plain = /([A-ZА-ЯЁЎҚҒҲ][A-Za-zА-Яа-яЁёЎўҚқҒғҲҳʻʼ'`‘’.-]+(?:\s+[A-ZА-ЯЁЎҚҒҲ][A-Za-zА-Яа-яЁёЎўҚқҒғҲҳʻʼ'`‘’.-]+){1,4})\s*$/.exec(party[1]!.split(/[,;:]|\n/).pop()!.trim());
    if (plain && !/NURA|договор|шартнома/i.test(plain[1]!)) return plain[1]!;
  }
  // Что сказано сразу после организации (до следующей): «именуемое «Поставщик»», «деб юритилади», «Sotuvchi»
  const roleAfter = (m: RegExpMatchArray) => {
    const next = all.find((o) => o.index! > m.index!);
    const end = Math.min(text.length, m.index! + m[0].length + 180, next?.index ?? Infinity);
    const w = text.slice(m.index! + m[0].length, end);
    if (!/именуем|в\s+дальнейшем|кейинги|keyingi|деб\s+юрит|deb\s+yurit|бундан\s+буён|bundan\s+buyon|деб\s+атал|deb\s+atal|\(\s*[«"“]?\s*(?:поставщик|продавец|покупател|заказчик|сотувчи|sotuvchi|харидор|xaridor)/i.test(w)) return null;
    const s1 = w.search(SUPPLIER_ROLE), b1 = w.search(BUYER_ROLE);   // какая роль названа первой
    return s1 >= 0 && (b1 < 0 || s1 < b1) ? 'S' : b1 >= 0 ? 'B' : null;
  };
  const named = orgs.map((m) => [m, roleAfter(m)] as const);
  const bySide = named.find(([, r]) => r === 'S');
  if (bySide) return tidy(bySide[0]);
  // Реквизиты/подписи: «ПОСТАВЩИК:» (или строкой выше) и организация
  for (const lab of text.matchAll(/(?:^|\n)[ \t]*(?:поставщик|продавец|исполнитель|сотувчи|етказиб\s+берувчи|бажарувчи|ижрочи|sotuvchi|yetkazib\s+beruvchi|bajaruvchi|ijrochi)[ \t]*[:\n]/gi)) {
    const m = orgs.find((o) => o.index! > lab.index! && o.index! - lab.index! < 160);
    if (m) return tidy(m);
  }
  const first = named.find(([, r]) => r !== 'B');
  return first ? tidy(first[0]) : null;
}

const SUP_HEAD = /^(?:поставщик|продавец|исполнитель|подрядчик|сотувчи|етказиб\s+берувчи|бажарувчи|ижрочи|пудратчи|sotuvchi|yetkazib\s+beruvchi|bajaruvchi|ijrochi|pudratchi|supplier|seller)(?![а-яёa-zўқғҳ])/i;
const BUY_HEAD = /^(?:покупатель|заказчик|харидор|буюртмачи|мижоз|xaridor|buyurtmachi|mijoz|buyer|customer)(?![а-яёa-zўқғҳ])/i;
const FORM_START = new RegExp(`^(?:[«"“]|(?:${FORMS})\\s)`);
const LABEL = /^\s*([A-Za-zА-Яа-яЁёЎўҚқҒғҲҳʻʼ'`./ ]{2,40}?)\s*:\s*(.*)$/;

/** Одно и то же название, записанное по-разному (кавычки, форма, регистр) — оставляем как было. */
function sameName(a: string, b: string | null): boolean {
  if (!b) return false;
  const k = (x: string) => x.toLowerCase().replace(new RegExp(`(?<![a-zа-яё])(?:${FORMS.toLowerCase()})(?![a-zа-яё])`, 'g'), ' ').replace(/[^a-zа-яё0-9ўқғҳ]+/g, '');
  const x = k(a), y = k(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
}

/**
 * Реквизиты поставщика из конца договора: «7. Юридические адреса и реквизиты сторон → Исполнитель → Наименование: …, ИНН: …, МФО: …».
 * Ищется заголовок роли поставщика отдельной строкой (или «ПОСТАВЩИК: ООО "…"»), блок — до заголовка другой стороны.
 * Если блок принадлежит нам (наш ИНН / NURA) или колонки слиты в одну строку («Поставщик Покупатель») — null.
 */
export function parseRequisites(text: string, ownInn?: string | null): Requisites | null {
  const lines = text.split('\n').map((l) => l.trim());
  let start = -1;
  lines.forEach((l, i) => { if (/реквизит|rekvizit|юридические\s+адреса|манзил(?:лар)?и?\s+ва|manzil(?:lar)?i?\s+va/i.test(l)) start = i; });
  if (start < 0) start = Math.floor(lines.length * 0.55);
  const head = (l: string) => {
    const m = SUP_HEAD.exec(l) ?? BUY_HEAD.exec(l);
    if (!m || l.length > 160) return null;
    const rest = l.slice(m[0].length).trim();
    if (rest && !/^[:–—-]/.test(rest) && !FORM_START.test(rest)) return null;   // «Поставщик обязуется…» — это текст, а не заголовок
    return { sup: SUP_HEAD.test(l), inline: rest.replace(/^[:–—-]\s*/, '') };
  };
  let at = -1, inline = '';
  for (let i = start; i < lines.length; i++) { const h = head(lines[i]!); if (h?.sup) { at = i; inline = h.inline; break; } }
  if (at < 0) return null;
  if (BUY_HEAD.test(inline)) return null;   // две колонки в одной строке — не разобрать
  const block: string[] = [];
  for (let i = at + 1; i < lines.length && block.length < 30; i++) { if (head(lines[i]!)) break; block.push(lines[i]!); }
  // Значение поля и его продолжение на следующих строках (до следующего «Поле:»)
  const field = (re: RegExp, more = 2): string | null => {
    for (let i = 0; i < block.length; i++) {
      const m = LABEL.exec(block[i]!);
      if (!m || !re.test(m[1]!.trim())) continue;
      const parts = [m[2]!.trim()];
      for (let j = i + 1; j < block.length && j <= i + more && block[j] && !LABEL.test(block[j]!); j++) parts.push(block[j]!);
      const v = parts.join(' ').replace(/\s+/g, ' ').trim();
      return v || null;
    }
    return null;
  };
  const all = block.join('\n');
  let name = field(/^(?:наименование|название|организация|полное\s+наименование|номи|nomi|корхона|korxona|компания|фирма|ф\.?и\.?о\.?)/i) || inline || null;
  if (!name) name = block.find((l) => l && !LABEL.test(l) && /[A-Za-zА-Яа-яЁё]{3}/.test(l) && !/^\d|г\.|ул\.|улица|район|tumani|ko.chasi/i.test(l) && l.length < 120) ?? null;
  name = name ? name.replace(/[«“]/g, '"').replace(/[»”]/g, '"').replace(/\s*,?\s*(?:ИНН|СТИР|STIR|INN)\b.*$/i, '').replace(/\s*\(\s*\d{3,6}\s*-[^)]*\)\s*$/, '').replace(/\s+/g, ' ').trim() || null : null;
  const innM = /(?:ИНН|СТИР|STIR|INN|ПИНФЛ|JSHSHIR|ЖШШИР)[^\d\n]{0,8}(\d{3} ?\d{3} ?\d{3}(?: ?\d{5})?)(?!\d)/i.exec(all);
  const inn = innM ? innM[1]!.replace(/ /g, '') : null;
  const mfo = /(?:МФО|MFO|код\s+банка)[^\d\n]{0,8}(\d{5})(?!\d)/i.exec(all)?.[1] ?? null;
  const account = (/(?:р\/с|р\/сч|х\/р|ҳ\/р|x\/r|h\/r|расч[её]тный\s+сч[её]т|hisob\s+raqam|ҳисоб\s+рақам)[^\d\n]{0,12}(\d{20})(?!\d)/i.exec(all) ?? /(?<!\d)(\d{20})(?!\d)/.exec(all))?.[1] ?? null;
  const bank = field(/^(?:банк|bank|банк\s+номи|bank\s+nomi)/i);
  const address = field(/^(?:адрес|юр\.?\s*адрес|юридический\s+адрес|manzil|манзил|manzili|манзили)/i);
  const phone = field(/^(?:телефон|тел\.?|tel\.?|phone)/i, 0);
  if ((inn && ownInn && inn === ownInn) || (name && /NURA/i.test(name))) return null;   // это наш блок
  if (!name && !inn) return null;
  return { name, inn, mfo, account, bank, address, phone: phone && /\d{5}/.test(phone) ? phone : null };
}

/**
 * Документ — спецификация/приложение к договору: заголовок «СПЕЦИФИКАЦИЯ № 30», «Приложение № 30 к Договору № 131» —
 * в начале текста или отдельной строкой. Упоминание в тексте договора («согласно Спецификации (Приложение №1)») не считается.
 */
export function docSpec(text: string): { no: string; date: string | null } | null {
  // Протокол подписания Didox/Faktura: «Название документа Спецификация» + «Номер и дата документа № 30 от 11.12.2026»
  const dx = /Название\s+документа[ \t]+(?:[CС]пецификаци[яи]|приложени[ея])[^\n]*\n[ \t]*Номер\s+и\s+дата\s+документа[ \t]*№?[ \t]*([0-9]{1,4}[А-Яа-яA-Za-z]?)[ \t]+от[ \t]+(\d{1,2})[./](\d{1,2})[./](\d{4})/i.exec(text);
  if (dx) return { no: dx[1]!.toLowerCase(), date: `${dx[4]}-${dx[3]!.padStart(2, '0')}-${dx[2]!.padStart(2, '0')}` };
  // Шапка — до номера договора («Приложение № 30 к Договору № 131»), иначе в «Предмете договора» найдётся «(Приложение №1)»
  const at = contractNoRe(60).exec(text)?.index ?? 0;
  const head = specOf(text.slice(0, Math.min(at, 500)));
  const line = /(?:^|\n)[ \t]*((?:[CС]пецификаци[яи]|[CС]пец\.?|приложени[ея])[ \t]*№[^\n]*(?:\n[^\n]*)?)/i.exec(text);
  const a = head ?? (line ? specOf(line[1]!) : null);
  if (!a) return null;
  // Дата может быть в другой строке заголовка: «СПЕЦИФИКАЦИЯ № 30» … «от 11.12.2026» — берём из повторного упоминания с датой
  if (!a.date) {
    for (const m of text.matchAll(/(?:[CС]пецификаци[яи]|[CС]пец(?:\.|(?![а-яёa-z]))|приложени[ея])[^\n]{0,40}/gi)) {
      const s = specOf(m[0]);
      if (s?.no === a.no && s.date) return s;
    }
  }
  return a;
}

/** Номер и дата из имени файла: «Шартнома (СК)_ №54 27.11.2026 дан.pdf», «Договор 1241Ш от 01.02.2026.docx». */
export function parseFilename(name: string): { number: string | null; date: string | null } {
  const base = name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' ');
  const n = /№+\s*([0-9A-Za-zА-Яа-яЁё][0-9A-Za-zА-Яа-яЁё\-/]*)/.exec(base) ?? /(?:договор|контракт|шартнома|shartnoma)[а-яё]*\s+(?:поставки\s+)?(\d[0-9A-Za-zА-Яа-яЁё\-/]*)/i.exec(base);
  // «Произвольный_документ_30_от_11_12_2026» — дата через подчёркивания
  const d = /(\d{2})[./](\d{2})[./](\d{4})/.exec(base) ?? /(?:от|dan)\s+(\d{2})\s+(\d{2})\s+(\d{4})(?!\d)/i.exec(base);
  const n2 = n ? null : /(?:^|\s)(\d[0-9A-Za-zА-Яа-яЁё\-/]*)\s+(?:от|dan)\s+\d/i.exec(base);
  return { number: n ? n[1]!.replace(/[-/]+$/, '') : n2 ? n2[1]! : null, date: d ? `${d[3]}-${d[2]}-${d[1]}` : null };
}

/** Первая строка таблицы спецификации («№ | Наименование изделия | Ед. изм | Кол-во…»): название, без единиц и чисел. */
export function parseSpecRow(text: string): string | null {
  for (const head of text.matchAll(/наименование\s+(?:изделия|изделий|товара|товаров|продукции|материала|оборудования)|маҳсулот\s+номи|mahsulot\s+nomi|товар\s+номи|№\s*наименование(?=\s)/gi)) {
    const r = specRowAt(text, head.index!);
    if (r) return r;
  }
  // Заголовок таблицы оторван от строк (PDF из ЭДО — строки вперемешку): строка «1 Ролик 100мм шт 50 70 000,00 …»;
  // длинное название переносится: «1 Тепловая пушка ТВ-3М, 230 В, 3» + «реж. вентилятор, 1500/3000 Вт шт 2 450 000,00 …»
  const row = /(?:^|\n)(?=[ \t]*1[.)]?[ \t]+\p{L}[^\n]*?(?:\n[^\n]*?)?[ \t](?:шт|штук|кг|тн?|м[23²³]?|пог\.?\s*м|компл|упак|рул|лист|л|дона|қоп)\.?[ \t]+\d[^\n]*\d[.,]\d{2})/u.exec(text);
  if (!row) return null;
  return text[row.index] === '\n' ? specRowAt(text, row.index) : specRowAt(`\n${text}`, 0);
}

function specRowAt(text: string, at: number): string | null {
  const lines = text.slice(at, at + 3000).split('\n').slice(1);
  // «1 Азот газообразный …» или «1» отдельной строкой, а название — со следующей
  const i = lines.findIndex((l, k) => /^\s*1[.)]?\s+\p{L}/u.test(l) || (/^\s*1[.)]?\s*$/.test(l) && /^\s*\p{L}/u.test(lines[k + 1] ?? '')));
  if (i < 0 || i > 15) return null;
  if (/^\s*1[.)]?\s*$/.test(lines[i]!)) { lines.splice(i, 2, `1 ${lines[i + 1]!.trim()}`); }
  const UNIT = /^(?:пог|шт|кг|тн?|м[23²³]?|компл|комп|л|упак|рул|пар|лист|набор|кв)\.?(?:\s|$)|^\d[\d.,]*(?:\s+\d[\d.,]*)*$/i;   // единица или чистые числа — конец названия («8732-78» из ГОСТа — продолжение)
  const parts = [lines[i]!.replace(/^\s*1[.)]?\s+/, '')];
  // Код каталога («02710003001000000 - Дизел») — уже не название
  // продолжение названия — до единицы, чисел, кода каталога или «-» (пустая графа)
  for (const l of lines.slice(i + 1, i + 5)) { if (UNIT.test(l.trim()) || /^\s*2[.)]?\s/.test(l) || /^\s*\d{8,}/.test(l) || /^\s*[-–—]\s/.test(l)) break; parts.push(l.trim()); }
  if (/^(?:предмет\s|общие\s+положени|термины)/i.test(parts[0]!.trim())) return null;   // «1. ПРЕДМЕТ ДОГОВОРА» — раздел, а не строка таблицы
  let name = parts.join(' ').split(/\s+[-–—]\s+(?:штук|шт|кг|м|л)|\s+(?:пог\.?\s*м|шт|штук|кг|тн?|м[23²³]?|компл|қоп|дона|литр|тонна|tonna|dona)\.?\s+\d/i)[0]!.replace(/\s+\d[\d\s.,]*$/, '').replace(/\s+/g, ' ').trim();
  if (name.length < 3) return null;
  const rest = lines.slice(i + 1, i + 60);
  const end = rest.findIndex((l) => /итого|всего|жами|jami/i.test(l));
  const more = rest.slice(0, end < 0 ? 40 : end).some((l) => /^\s*2[.)]?\s+\p{L}/u.test(l));
  if (name.length > 200) name = name.slice(0, 200).replace(/\s+\S*$/, '') + '…';
  return more ? `${name} и др.` : name;
}

/** Общие слова, которые не говорят, что именно поставляется. */
const GENERIC_GOODS = /^(?:товар[а-яё]*|продукци[а-яё]*|материал[а-яё]*|издели[а-яё]*|оборудовани[а-яё]*|груз[а-яё]*|имущество)?(?:\s+(?:по|согласно|в\s+соответствии\s+со?)\s+(?:спецификаци|приложени|счет|счёт|заявк)[а-яё]*.*)?$/i;

/**
 * Товар из раздела «Предмет договора» («Поставщик обязуется поставить краску водоэмульсионную…»,
 * «поставка краски», «товар («Кабель ВВГ 3x2,5»)»), иначе из строки «Наименование товара: …».
 * Слова «товар/продукция по спецификации» без названия — не товар (null).
 */
export function parseGoods(text: string): string | null {
  const row = parseSpecRow(text);
  if (row) return row[0]!.toUpperCase() + row.slice(1);
  const cands: string[] = [];
  // Раздел «Предмет договора»; без заголовка — фраза «Поставщик обязуется поставить/передать…»
  const subj = /предмет\s+(?:настоящего\s+)?(?:договора|контракта)\s*[:.\-–—]?\s*/i.exec(text) ?? /обязуется\s+(?=поставить|поставлять|передать|продать|изготовить)/i.exec(text);
  if (subj) {
    let zone = text.slice(subj.index + subj[0].length, subj.index + subj[0].length + 500);
    // Заголовок раздела на отдельной строке: текст начинается с «1.1.» — пропускаем номер, раздел кончается на следующем пункте
    zone = zone.replace(/^\s*(?:\d+(?:\.\d+)*\.?\s+)?/, '').split(/\n\s*\d+(?:\.\d+)*\.?\s/)[0]!.replace(/\s*\n\s*/g, ' ');
    const quoted = /(?:товар[а-яё]*|продукци[а-яё]*)\s*\(?\s*[«"“]([^»"”\n]{2,150})[»"”]/i.exec(zone);
    if (quoted) cands.push(quoted[1]!);
    const verb = /(?:поставить|поставлять|поставку|поставка|поставки|передать\s+в\s+собственность|продать|изготовить\s+и\s+поставить|изготовление\s+и\s+поставк[ау])\s+(?:(?:покупател[а-яё]*|в\s+собственность\s+покупател[а-яё]*)\s+)?(?:(?:на\s+условиях\s+настоящего\s+договора|в\s+адрес\s+покупателя)\s+)?(?:следующ[а-яё]+\s+)?(?:товар[а-яё]*|продукци[а-яё]*)?\s*[:\-–—]?\s*(.+)/i.exec(zone);
    if (verb) cands.push(verb[1]!);
  }
  const named = /наименование\s+(?:товара|продукции)\s*[:\-–—]\s*([^\n]{2,200})/i.exec(text);
  if (named) cands.push(named[1]!);
  for (const c of cands) {
    const g = c
      .split(/\s*\(\s*далее|\s*[-–—,]\s*далее|\s*,?\s+а\s+покупател|\s+в\s+соответствии\s+с|\s+согласно\s|\s+в\s+количестве|\s+по\s+цен|\s+в\s+ассортименте|\s+(?:на\s+)?(?:общую\s+)?сумм|\s+в\s+сроки?\s|\s+на\s+условиях|[;\n]|\.(?:\s|$)/i)[0]!
      .replace(/^[«"“(\s]+|[»"”)\s,:]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (g.length < 3 || !/^\p{L}/u.test(g) || GENERIC_GOODS.test(g) || /^(?:покупател|поставщик|заказчик|продав|согласно|в\s+соответствии|в\s+количестве|в\s+ассортименте|по\s+(?:спецификац|цен|заявк|счет|счёт))/i.test(g)) continue;
    const s = g.length > 200 ? g.slice(0, 200).replace(/\s+\S*$/, '') + '…' : g;
    return s[0]!.toUpperCase() + s.slice(1);
  }
  return null;
}

const normNo = (s: string) => s.toLowerCase().replace(/[\s\-_/]+/g, '');
/**
 * Сверка ответа ИИ с тем, что написано в тексте документа (DOCX/PDF с текстом), — цифры из документа точнее:
 * - сумма: ИИ отдал округлённую («3740400» вместо «3 740 400,02»), а в тексте та же сумма до тийинов — берём из текста;
 * - номер: ИИ отдал часть номера («П» вместо «П 354») — берём полный из текста.
 */
export function checkAgainstText(ai: Extracted, fromText: Extracted): void {
  if (ai.amount && fromText.amount) {
    const a = Number(ai.amount), t = Number(fromText.amount);
    if (a !== t && Number.isFinite(a) && Number.isFinite(t) && Math.abs(a - t) < 1) ai.amount = fromText.amount;
  }
  if (!ai.amount && fromText.amount && !(ai.amountDelta ?? fromText.amountDelta)) ai.amount = fromText.amount;
  // доп. соглашение, найденное по заголовку текста
  if (fromText.amendmentNo && !ai.amendmentNo) { ai.amendmentNo = fromText.amendmentNo; ai.amendmentDate ??= fromText.amendmentDate; }
  if (ai.amendmentNo && !ai.amountDelta && fromText.amountDelta && !ai.amount) ai.amountDelta = fromText.amountDelta;
  const an = ai.contractNumber, tn = fromText.contractNumber;
  if (an && tn && normNo(tn) !== normNo(an) && normNo(tn).startsWith(normNo(an)) && !/\d/.test(an)) ai.contractNumber = tn;
  if (!an && tn) ai.contractNumber = tn;
}

const PROMPT = `Это договор поставки, спецификация или приложение к договору (Узбекистан, текст на русском или узбекском, кириллица или латиница). Наша компания — покупатель (СП ООО «NURA-HIGH-TECHNOLOGIES»).
Извлеки данные ПОСТАВЩИКА (продавца/исполнителя) и договора. Если поля нет в документе — верни null, ничего не придумывай.
Правила:
- Номер договора переписывай полностью, как в документе, включая буквы и части через пробел или дефис: «к Договору № 266 М4 от 10.07.2026» → «266 М4»; «№№54» → «54».
- Если это спецификация или приложение «к договору № X» — в contractNumber/contractDate номер и дата ДОГОВОРА (X), а номер и дата самой спецификации/приложения — в specNo/specDate. Для обычного договора specNo и specDate = null.
- Узбекские слова: «шартнома/shartnoma» = договор, «сотувчи/sotuvchi», «етказиб берувчи», «бажарувчи/bajaruvchi», «ижрочи» = поставщик, «харидор/xaridor», «буюртмачи», «мижоз» = покупатель, «жами/jami» = итого, «шартноманинг умумий миқдори/суммаси/қиймати» = общая сумма договора, «сўм/so'm» = UZS, «шартнома тузиш санаси» = дата договора, «маҳсулот номи» = наименование товара, «СТИР/STIR» = ИНН, «МЧЖ/MChJ» = ООО, «OK/ОК» (оилавий корхона) = семейное предприятие, «XT/ХТ» = частный предприниматель; «(бундан буён "Бажарувчи" деб аталади)» = «далее именуемый Исполнитель» — это поставщик.
- Слова-роли («ПОСТАВЩИК», «Покупатель», «Сотувчи») — не название организации. Название — то, что в кавычках рядом с формой (ООО/МЧЖ/MChJ…).
- Название и ИНН (СТИР) поставщика бери из реквизитов поставщика в конце договора («Юридические адреса и реквизиты сторон» → «Исполнитель/Поставщик/Сотувчи» → «Наименование», «ИНН»), не покупателя и не банка. ИНН — 9 цифр, у ИП (ЯТТ) бывает ПИНФЛ из 14 цифр. Поставщик-ИП может быть записан просто ФИО без формы (TESTOV ALI VALIYEVICH).
- Сумму переписывай точно, как в документе, вместе с тийинами/центами, ничего не округляй: «3 740 400,02» → "3740400.02".
- Сумма договора — полная (с НДС): «Общая сумма договора», «Шартноманинг умумий суммаси/миқдори», иначе последнее число строки «ИТОГО/Жами». Если сумма написана прописью («Сорок три миллиона восемь тысяч сум 00 тийин») — переведи в число (43008000); «62 тийин» — это копейки (.62), а не сумма. «43 008 000-00» = 43008000.00. Не путай с суммой НДС («в т.ч. НДС»).
- Если это ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ (доп. соглашение, «Қўшимча келишув», «Qo'shimcha kelishuv») к договору или спецификации: его номер и дата — в amendmentNo/amendmentDate; в contractNumber/contractDate — номер и дата ДОГОВОРА; если соглашение к спецификации — номер и дата спецификации в specNo/specDate. В amount — НОВАЯ общая сумма договора/спецификации после соглашения (если она указана); если указано только изменение («увеличить на 20 000 000», «уменьшить на 5 000 000») — amount = null, а изменение со знаком — в amountDelta. Для обычного договора и спецификации amendmentNo, amendmentDate и amountDelta = null.
График оплаты — проценты от общей суммы договора по порядку (например предоплата 30 %, затем 70 % после поставки).
Если график задан суммами, переведи их в проценты от общей суммы.`;

/**
 * Чтение договора. С ключом Anthropic — Claude (понимает и сканы/фото); без ключа — текст DOCX/PDF разбирается правилами,
 * а скан без ключа прочитать нельзя (вернётся пустой результат с пояснением).
 */
export async function extractContract(cfg: Config, buf: Buffer, kind: FileKind, mime: string, ownInn?: string | null, filename?: string | null): Promise<ExtractResult> {
  const r = await extractInner(cfg, buf, kind, mime, ownInn, filename);
  // Номера/даты нет в тексте (скан, нестандартный бланк) — берём из имени файла, если оно их содержит
  if (filename && (!r.data.contractNumber || !r.data.contractDate)) {
    const f = parseFilename(filename);
    if (!r.data.contractNumber && f.number) { r.data.contractNumber = f.number; r.data.contractDate ??= f.date; r.fromFilename = true; }
    else if (!r.data.contractDate && f.date && r.data.contractNumber && f.number && f.number === r.data.contractNumber) r.data.contractDate = f.date;
  }
  // Спецификация без даты в тексте: «Произвольный_документ_30_от_11_12_2026.pdf» — дата спецификации №30 из имени файла
  r.data.specNo ??= null; r.data.specDate ??= null; r.data.amendmentNo ??= null; r.data.amendmentDate ??= null; r.data.amountDelta ??= null;
  if (filename && r.data.specNo && !r.data.specDate) {
    const f = parseFilename(filename);
    if (f.date && f.number && f.number.toLowerCase() === r.data.specNo.toLowerCase()) r.data.specDate = f.date;
  }
  return r;
}

async function extractInner(cfg: Config, buf: Buffer, kind: FileKind, mime: string, ownInn?: string | null, filename?: string | null): Promise<ExtractResult> {
  void filename;
  let text = '';
  try { text = kind === 'docx' ? await docxText(buf) : kind === 'pdf' ? await pdfText(buf) : ''; } catch { text = ''; }

  if (cfg.ANTHROPIC_API_KEY) {
    try {
      const client = new Anthropic({ apiKey: cfg.ANTHROPIC_API_KEY, timeout: 180_000, maxRetries: 2, ...(cfg.NODE_ENV === 'test' && cfg.ANTHROPIC_BASE_URL ? { baseURL: cfg.ANTHROPIC_BASE_URL } : {}) });
      const content: Anthropic.ContentBlockParam[] = [];
      if (kind === 'pdf') content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } });
      else if (kind === 'image') content.push({ type: 'image', source: { type: 'base64', media_type: mime === 'image/png' ? 'image/png' : 'image/jpeg', data: buf.toString('base64') } });
      else content.push({ type: 'text', text: `Текст договора:\n\n${text.slice(0, 150_000)}` });
      content.push({ type: 'text', text: ownInn ? `${PROMPT}\nИНН нашей компании (покупателя): ${ownInn} — это НЕ ИНН поставщика.` : PROMPT });
      const r = await client.messages.parse({
        model: cfg.ANTHROPIC_MODEL, max_tokens: 16000,
        messages: [{ role: 'user', content }],
        output_config: { format: zodOutputFormat(ExtractedSchema) },
      });
      if (r.stop_reason === 'refusal') throw new Error('модель отказалась обрабатывать документ');
      if (r.stop_reason === 'max_tokens') throw new Error('ответ модели обрезан');
      if (!r.parsed_output) throw new Error('модель вернула данные не по схеме');
      const d = r.parsed_output;
      if (ownInn && d.supplierInn === ownInn) d.supplierInn = null;
      const req = text ? parseRequisites(text, ownInn) : null;
      if (req) { d.supplierName ??= req.name; d.supplierInn ??= req.inn; }
      if (text.trim()) checkAgainstText(d, parseContractText(text, ownInn));
      d.items = cleanItems(d.items ?? []);
      if (!d.items.length && text.trim()) d.items = parseItems(text);
      return { data: { ...d, requisites: req, paymentTerms: d.paymentTerms.filter((t) => t.percent > 0 && t.percent <= 100) }, method: 'ai' };
    } catch (e) {
      const msg = e instanceof Anthropic.APIError ? `Claude API: ${e.status ?? ''} ${e.message}` : (e as Error).message;
      if (!text.trim()) return { data: { ...EMPTY }, method: 'none', warning: `Не удалось прочитать договор (${msg}).` };
      return { data: parseContractText(text, ownInn), method: 'text', warning: `ИИ недоступен (${msg}) — данные взяты из текста, проверьте их.` };
    }
  }
  if (!text.trim()) {
    return { data: { ...EMPTY }, method: 'none', warning: kind === 'image' || kind === 'pdf'
      ? 'В файле нет текста (скан или фото). Для чтения сканов нужен ключ ANTHROPIC_API_KEY на сервере. Пока можно написать номер договора сообщением.'
      : 'Не удалось прочитать текст файла.' };
  }
  return { data: parseContractText(text, ownInn), method: 'text' };
}

/** Строки товаров от ИИ: числа — как в документе (с тийинами), строки без цены отбрасываются. */
export function cleanItems(items: Extracted['items']): Extracted['items'] {
  const n = (v: string | null) => { if (!v) return null; const t = v.replace(/[\s\u00a0]/g, '').replace(',', '.'); return /^\d+(\.\d+)?$/.test(t) && Number(t) > 0 ? t : null; };
  return items.map((i) => ({ name: i.name.replace(/\s+/g, ' ').trim().slice(0, 300), unit: i.unit?.trim().slice(0, 30) || null, qty: n(i.qty), price: n(i.price) ? Number(n(i.price)).toFixed(2) : '', amount: n(i.amount) ? Number(n(i.amount)).toFixed(2) : null }))
    .filter((i) => i.name.length >= 2 && i.price).slice(0, 200);
}
