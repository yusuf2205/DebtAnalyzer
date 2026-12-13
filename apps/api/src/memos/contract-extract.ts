import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import JSZip from 'jszip';
import { z } from 'zod';
import type { Config } from '../config';
import { contractNoRe } from './memo-format';

/** Что удалось прочитать из файла договора. Все поля необязательны: пользователь подтверждает их в боте. */
export const ExtractedSchema = z.object({
  contractNumber: z.string().nullable().describe('Номер договора/контракта как в документе, без «№» (например «1241Ш»)'),
  contractDate: z.string().nullable().describe('Дата договора в формате YYYY-MM-DD'),
  supplierName: z.string().nullable().describe('Наименование поставщика/продавца/исполнителя (НЕ покупателя), с организационной формой, например ООО "FERRUM METALL GROUP"'),
  supplierInn: z.string().nullable().describe('ИНН поставщика (9 цифр), не покупателя'),
  amount: z.string().nullable().describe('Общая сумма договора числом без пробелов, точка — разделитель дробной части, например "249210000.00"'),
  currency: z.enum(['UZS', 'USD', 'EUR', 'RUB']).nullable().describe('Валюта суммы договора; сум = UZS'),
  orderNo: z.string().nullable().describe('Номер заказа или проекта, если указан в договоре'),
  goods: z.string().nullable().describe('Кратко: что поставляется (до 100 символов)'),
  paymentTerms: z.array(z.object({
    percent: z.number().describe('Процент от суммы договора для этого этапа'),
    label: z.string().nullable().describe('Кратко: когда платится этап, например «предоплата», «после поставки»'),
  })).describe('График оплаты по порядку этапов; пустой массив, если не указан'),
});
export type Extracted = z.infer<typeof ExtractedSchema> & { supplierInns?: string[] };
export interface ExtractResult { data: Extracted; method: 'ai' | 'text' | 'none'; warning?: string; /** номер взят из имени файла */ fromFilename?: boolean }

export type FileKind = 'pdf' | 'docx' | 'image';
export const EMPTY: Extracted = { contractNumber: null, contractDate: null, supplierName: null, supplierInn: null, amount: null, currency: null, orderNo: null, goods: null, paymentTerms: [] };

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
  const out: Extracted = { ...EMPTY, paymentTerms: [] };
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
  const inns = [...new Set([...text.matchAll(/(?<![A-Za-zА-Яа-яЁё])(?:ИНН|СТИР|STIR|INN)[:\s№]*(\d{3} ?\d{3} ?\d{3})(?!\d)/gi)].map((m) => m[1]!.replace(/ /g, '')))].filter((x) => x !== ownInn);
  out.supplierInns = inns;
  if (inns.length === 1) out.supplierInn = inns[0]!;
  const MONEY = /\d{1,3}(?: \d{3})+(?:[.,]\d{1,2})?|\d{4,}(?:[.,]\d{1,2})?/;
  // Узбекский: «Шартноманинг умумий миқдори Ўн етти миллион сўм 00 тийин (…), (17 000 000.00)» — после слов бывает сумма прописью
  // с «00 тийин», поэтому берём первое число, похожее на деньги (с разрядами или от 4 цифр)
  const uzSum = (): { 1: string; index: number } | null => {
    const m = /(?:шартнома(?:нинг)?\s+(?:умумий\s+)?(?:суммаси|миқдори|қиймати)|shartnoma(?:ning)?\s+(?:umumiy\s+)?(?:summasi|miqdori|qiymati))([^\n]{0,300})/i.exec(text);
    const n = m ? MONEY.exec(m[1]!) : null;
    return m && n ? { 1: n[0], index: m.index } : null;
  };
  const sum = /(?:общая\s+)?сумма\s+(?:настоящего\s+)?(?:договора|контракта)[^0-9]{0,120}?(\d[\d ]{2,}(?:[.,]\d{1,2})?)/i.exec(text) ?? uzSum();
  if (sum) out.amount = sum[1]!.trim().replace(/ /g, '').replace(',', '.');
  // Сумма договора не указана («определяется счетами-фактурами») — берём из спецификации: «Общая сумма спецификации …» или строка «ИТОГО»
  let sumAt = sum?.index ?? -1;
  if (!out.amount) {
    const spec = /общая\s+сумма\s+(?:спецификации|поставки|заказа)[^0-9\n]{0,80}(\d{1,3}(?: \d{3})+(?:[.,]\d{1,2})?|\d{4,}(?:[.,]\d{1,2})?)/i.exec(text);
    const itogo = /(?:итого|жами|jami)\s*:?([^\n]*)/i.exec(text);
    const last = itogo ? [...itogo[1]!.matchAll(/\d{1,3}(?: \d{3})+(?:[.,]\d{1,2})?|\d{4,}(?:[.,]\d{1,2})?/g)].pop() : undefined;
    if (spec) { out.amount = spec[1]!.replace(/ /g, '').replace(',', '.'); sumAt = spec.index; }
    else if (last) { out.amount = last[0].replace(/ /g, '').replace(',', '.'); sumAt = Math.max(0, itogo!.index - 1500); }
  }
  const SUM = /(?:^|[^а-яё])(?:сум|сўм)(?![а-яё])|uzs/;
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
  return out;
}

const FORMS = 'ООО|ОАО|АО|ЧП|ИП|МЧЖ|ХК|OOO|LLC|JV|MChJ|MCHJ|XK|QK|AJ|АЖ|ЧФ|XF|YaTT|ЯТТ';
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
  const orgs = all.filter((m) => !/NURA/i.test(m[0]) && !ROLE_NAME.test(m[1] ?? m[2] ?? ''));
  const party = /([^\n]{0,200}?)\s*,?\s*именуем[а-яё]*\s+(?:в\s+дальнейшем\s+)?[«"“]?\s*(?:поставщик|продавец|исполнитель)/i.exec(text);
  if (party) {
    const m = [...party[1]!.matchAll(org)].filter((x) => !ROLE_NAME.test(x[1] ?? x[2] ?? '')).pop();
    if (m && !/NURA/i.test(m[0])) return tidy(m);
  }
  // Что сказано сразу после организации (до следующей): «именуемое «Поставщик»», «деб юритилади», «Sotuvchi»
  const roleAfter = (m: RegExpMatchArray) => {
    const next = all.find((o) => o.index! > m.index!);
    const end = Math.min(text.length, m.index! + m[0].length + 180, next?.index ?? Infinity);
    const w = text.slice(m.index! + m[0].length, end);
    if (!/именуем|в\s+дальнейшем|кейинги|keyingi|деб\s+юрит|deb\s+yurit|\(\s*[«"“]?\s*(?:поставщик|продавец|покупател|заказчик|сотувчи|sotuvchi|харидор|xaridor)/i.test(w)) return null;
    const s1 = w.search(SUPPLIER_ROLE), b1 = w.search(BUYER_ROLE);   // какая роль названа первой
    return s1 >= 0 && (b1 < 0 || s1 < b1) ? 'S' : b1 >= 0 ? 'B' : null;
  };
  const named = orgs.map((m) => [m, roleAfter(m)] as const);
  const bySide = named.find(([, r]) => r === 'S');
  if (bySide) return tidy(bySide[0]);
  // Реквизиты/подписи: «ПОСТАВЩИК:» (или строкой выше) и организация
  for (const lab of text.matchAll(/(?:^|\n)[ \t]*(?:поставщик|продавец|исполнитель|сотувчи|етказиб\s+берувчи|sotuvchi|yetkazib\s+beruvchi)[ \t]*[:\n]/gi)) {
    const m = orgs.find((o) => o.index! > lab.index! && o.index! - lab.index! < 160);
    if (m) return tidy(m);
  }
  const first = named.find(([, r]) => r !== 'B');
  return first ? tidy(first[0]) : null;
}

/** Номер и дата из имени файла: «Шартнома (СК)_ №54 27.11.2026 дан.pdf», «Договор 1241Ш от 01.02.2026.docx». */
export function parseFilename(name: string): { number: string | null; date: string | null } {
  const base = name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' ');
  const n = /№+\s*([0-9A-Za-zА-Яа-яЁё][0-9A-Za-zА-Яа-яЁё\-/]*)/.exec(base) ?? /(?:договор|контракт|шартнома|shartnoma)[а-яё]*\s+(?:поставки\s+)?(\d[0-9A-Za-zА-Яа-яЁё\-/]*)/i.exec(base);
  const d = /(\d{2})[./](\d{2})[./](\d{4})/.exec(base);
  return { number: n ? n[1]!.replace(/[-/]+$/, '') : null, date: d ? `${d[3]}-${d[2]}-${d[1]}` : null };
}

/** Первая строка таблицы спецификации («№ | Наименование изделия | Ед. изм | Кол-во…»): название, без единиц и чисел. */
export function parseSpecRow(text: string): string | null {
  for (const head of text.matchAll(/наименование\s+(?:изделия|изделий|товара|товаров|продукции|материала|оборудования)|маҳсулот\s+номи|mahsulot\s+nomi|товар\s+номи/gi)) {
    const r = specRowAt(text, head.index!);
    if (r) return r;
  }
  return null;
}

function specRowAt(text: string, at: number): string | null {
  const lines = text.slice(at, at + 3000).split('\n').slice(1);
  const i = lines.findIndex((l) => /^\s*1[.)]?\s+\p{L}/u.test(l));
  if (i < 0 || i > 15) return null;
  const UNIT = /^(?:пог|шт|кг|тн?|м[23²³]?|компл|комп|л|упак|рул|пар|лист|набор|кв)\.?(?:\s|$)|^\d[\d.,]*(?:\s+\d[\d.,]*)*$/i;   // единица или чистые числа — конец названия («8732-78» из ГОСТа — продолжение)
  const parts = [lines[i]!.replace(/^\s*1[.)]?\s+/, '')];
  // Код каталога («02710003001000000 - Дизел») — уже не название
  for (const l of lines.slice(i + 1, i + 3)) { if (UNIT.test(l.trim()) || /^\s*2[.)]?\s/.test(l) || /^\s*\d{8,}/.test(l)) break; parts.push(l.trim()); }
  let name = parts.join(' ').split(/\s+(?:пог\.?\s*м|шт|кг|тн?|м[23²³]?|компл|қоп|дона|литр|тонна|tonna|dona)\.?\s+\d/i)[0]!.replace(/\s+\d[\d\s.,]*$/, '').replace(/\s+/g, ' ').trim();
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

const PROMPT = `Это договор поставки, спецификация или приложение к договору (Узбекистан, текст на русском или узбекском, кириллица или латиница). Наша компания — покупатель (СП ООО «NURA-HIGH-TECHNOLOGIES»).
Извлеки данные ПОСТАВЩИКА (продавца/исполнителя) и договора. Если поля нет в документе — верни null, ничего не придумывай.
Правила:
- Номер договора переписывай полностью, как в документе, включая буквы и части через пробел или дефис: «к Договору № 266 М4 от 10.07.2026» → «266 М4»; «№№54» → «54».
- Если это спецификация или приложение «к договору № X» — нужен номер и дата ДОГОВОРА (X), а не номер спецификации/приложения.
- Узбекские слова: «шартнома/shartnoma» = договор, «сотувчи/sotuvchi», «етказиб берувчи», «бажарувчи/bajaruvchi», «ижрочи» = поставщик, «харидор/xaridor», «буюртмачи», «мижоз» = покупатель, «жами/jami» = итого, «шартноманинг умумий миқдори/суммаси/қиймати» = общая сумма договора, «сўм/so'm» = UZS, «шартнома тузиш санаси» = дата договора, «маҳсулот номи» = наименование товара, «СТИР/STIR» = ИНН, «МЧЖ/MChJ» = ООО.
- Слова-роли («ПОСТАВЩИК», «Покупатель», «Сотувчи») — не название организации. Название — то, что в кавычках рядом с формой (ООО/МЧЖ/MChJ…).
- ИНН (СТИР) поставщика — 9 цифр из реквизитов поставщика, не покупателя.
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
      return { data: { ...d, paymentTerms: d.paymentTerms.filter((t) => t.percent > 0 && t.percent <= 100) }, method: 'ai' };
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
