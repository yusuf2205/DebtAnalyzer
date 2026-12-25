import { dec, money, type Dec } from '@pf/shared';
import { BadRequestException } from '@nestjs/common';

/** Этап оплаты в примечании записки: «30 % оплата (Аванс)». */
export const STAGES = { ADVANCE: 'Аванс', INTERIM: 'Промежуточная', FINAL: 'Финальная', FULL: 'Полная' } as const;
export type Stage = keyof typeof STAGES;

export interface PaymentTerm { percent: number; label?: string | null }

/** Настройки печатной формы (Уведомления → «Служебные записки»; хранятся в AppSetting 'memoTemplate'). */
export interface MemoTemplate {
  prefix: string;
  /** Следующий номер, если записок ещё не было (продолжение бумажной нумерации) */
  startNumber: number;
  addressee: string[];
  intro: string;
  signers: { title: string; name: string }[];
  copiesPerPage: 1 | 2 | 3;
  /** ИНН нашей компании (покупателя): бот не примет его за ИНН поставщика */
  ownInn: string;
}

export const DEFAULT_TEMPLATE: MemoTemplate = {
  prefix: 'CO-',
  startNumber: 3080,
  addressee: ['Директору', 'СП ООО «NURA-HIGH-TECHNOLOGIES»', 'Мирджалолов Ш.Ш'],
  intro: 'Просим Вас дать поручение отделу бухгалтерии произвести оплату по следующим договорам/контрактам:',
  signers: [
    { title: 'Начальник отдела', name: 'Холматов М.' },
    { title: 'Директор по Закупам и ВЭД', name: 'Жалолов Б.' },
    { title: 'Финансовый директор', name: 'Пулатов И.' },
  ],
  copiesPerPage: 3,
  ownInn: '308824313',
};

/** 191839900 -> «191 839 900»; дробная часть показывается, только если она есть (через запятую). */
export function fmtAmount(v: Dec | string): string {
  const m = money(v);
  const [i, f] = m.abs().toFixed(2).split('.');
  const int = i!.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return (m.isNeg() ? '−' : '') + int + (f === '00' ? '' : ',' + f);
}

/** 76.98 -> «76.98», 30.00 -> «30», 12.50 -> «12.5». */
export function fmtPercent(v: Dec | string | number): string {
  return dec(v).toDecimalPlaces(2).toString();
}

export const fmtDateRu = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

/** «Адилов Юсуф Рустамович» -> «Адилов Ю»; e-mail или одно слово — как есть. */
export function shortName(full: string): string {
  const p = full.trim().split(/\s+/).filter(Boolean);
  if (p.length < 2 || full.includes('@')) return full.trim();
  return `${p[0]} ${p[1]![0]!.toUpperCase()}`;
}

export const memoNote = (percent: Dec | string, stage: Stage) => `${fmtPercent(percent)} % оплата (${STAGES[stage]})`;

export interface SuggestInput {
  amount: Dec | string;      // сумма договора
  paid: Dec | string;        // уже оплачено (учтённое в долге)
  paymentEvents: number;     // сколько раз уже платили (платежи приложения + увеличения «Оплачено» из таблицы)
  memos: number;             // сколько действующих записок уже было по договору
  terms?: PaymentTerm[] | null;
}

export interface SuggestOption { key: string; label: string; percent: string; amount: string; stage: Stage; recommended: boolean }

export interface Suggestion {
  amount: string; paid: string; remaining: string; paidCount: number;
  terms: PaymentTerm[]; options: SuggestOption[]; reason: string;
}

const pctOf = (part: Dec, whole: Dec) => (whole.isZero() ? dec(0) : part.div(whole).times(100).toDecimalPlaces(2));

/**
 * Что предложить к оплате.
 *  - Если уже платили 2 раза и больше — оплачиваем весь остаток (финальная оплата).
 *  - Иначе берём очередной этап из графика договора (например, 30 % / 70 %): этап №(число оплат + 1).
 *    Если этап покрывает остаток или он последний — это финальная оплата на остаток.
 *  - Графика нет — предлагаем остаток; процент пользователь может ввести сам.
 * Сумма никогда не превышает остаток долга.
 */
export function suggest(i: SuggestInput): Suggestion {
  const amount = money(i.amount), paid = money(i.paid);
  const remaining = money(Decimal_max(amount.minus(paid), dec(0)));
  const n = Math.max(i.paymentEvents, i.memos);
  const terms = (i.terms ?? []).filter((t) => t.percent > 0 && t.percent <= 100);
  const base = { amount: amount.toFixed(2), paid: paid.toFixed(2), remaining: remaining.toFixed(2), paidCount: n, terms };
  if (remaining.lte(0)) return { ...base, options: [], reason: 'Договор оплачен полностью — платить нечего.' };

  const finalStage: Stage = n === 0 ? 'FULL' : 'FINAL';
  const rest: SuggestOption = { key: 'rest', label: n === 0 ? 'Вся сумма' : 'Весь остаток', percent: pctOf(remaining, amount).toFixed(2), amount: remaining.toFixed(2), stage: finalStage, recommended: false };
  const options: SuggestOption[] = [];
  let reason: string;
  if (n >= 2) {
    rest.recommended = true;
    reason = `Оплат по договору уже было: ${n}. Предлагается оплатить весь остаток.`;
  } else if (terms[n]) {
    const t = terms[n]!;
    const sum = money(amount.times(t.percent).div(100));
    if (sum.gte(remaining) || n === terms.length - 1) {
      rest.recommended = true;
      reason = `По графику договора это ${n + 1}-й этап (${fmtPercent(t.percent)} %) — оплачивается остаток.`;
    } else {
      options.push({ key: 'term', label: `По графику: ${fmtPercent(t.percent)} %`, percent: fmtPercent(t.percent), amount: sum.toFixed(2), stage: n === 0 ? 'ADVANCE' : 'INTERIM', recommended: true });
      reason = `По графику договора: ${n + 1}-й этап — ${fmtPercent(t.percent)} %${t.label ? ` (${t.label})` : ''}.`;
    }
  } else {
    rest.recommended = n > 0;
    reason = n === 0 ? 'Оплат ещё не было, график оплаты не найден — укажите процент или оплатите всю сумму.' : 'Была одна оплата, график не найден — предлагается остаток; можно указать другой процент.';
  }
  options.push(rest);
  return { ...base, options, reason };
}
function Decimal_max(a: Dec, b: Dec) { return a.gt(b) ? a : b; }

/**
 * Разбор ввода пользователя: «30%», «30 %», «12,5 %» — процент от суммы договора; «15 000 000», «1500.50» — сумма.
 * Возвращает сумму и процент, этап определяется по остатку. Ошибка — текстом.
 */
export function parseCustom(text: string, s: Pick<Suggestion, 'amount' | 'remaining' | 'paidCount'>): { amount: string; percent: string; stage: Stage } | { error: string } {
  const t = text.trim().replace(/ /g, ' ');
  const amount = dec(s.amount), remaining = dec(s.remaining);
  const m = /^(\d+(?:[.,]\d{1,2})?)\s*%$/.exec(t);
  let sum: Dec;
  if (m) {
    const p = dec(m[1]!.replace(',', '.'));
    if (p.lte(0) || p.gt(100)) return { error: 'Процент должен быть от 0 до 100.' };
    sum = money(amount.times(p).div(100));
  } else {
    const a = t.replace(/[\s']/g, '').replace(/(сум|sum|uzs|usd|eur|rub|cny)$/i, '');
    if (!/^\d+(?:[.,]\d{1,2})?$/.test(a)) return { error: 'Не понял. Напишите процент (например «30%») или сумму (например «15 000 000»).' };
    sum = money(a.replace(',', '.'));
    if (sum.lte(0)) return { error: 'Сумма должна быть больше нуля.' };
  }
  if (sum.gt(remaining)) return { error: `Это больше остатка по договору (${fmtAmount(remaining)}). Укажите сумму не больше остатка.` };
  const stage: Stage = sum.eq(remaining) ? (s.paidCount === 0 ? 'FULL' : 'FINAL') : s.paidCount === 0 ? 'ADVANCE' : 'INTERIM';
  return { amount: sum.toFixed(2), percent: (m ? dec(m[1]!.replace(',', '.')).toDecimalPlaces(2) : pctOf(sum, amount)).toFixed(2), stage };
}

/** Номер договора для сравнения: без пробелов, «№», точек в конце; латиница/кириллица одинакового начертания сводятся. */
export function normContractNo(raw: string | null | undefined): string {
  if (!raw) return '';
  const map: Record<string, string> = { a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х', y: 'у' };
  return raw.toLowerCase().replace(/^\s*(дог(овор)?\.?|контракт|шартнома|shartnoma)\s*/i, '').replace(/[№#\s"'«».\-_]/g, '').replace(/[a-z]/g, (ch) => map[ch] ?? ch);
}

/**
 * Ключи номера договора из реестра: весь текст и номер после «договор(у) поставки №».
 * В таблице бывает «СПЕЦИФИКАЦИЯ № 1 от 12.11.2026 к договору поставки № 1589-8» — договор находится по «1589-8».
 */
export function contractNoKeys(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out = new Set<string>([normContractNo(raw)]);
  for (const m of raw.matchAll(contractNoRe(40))) out.add(normContractNo(m[1]!.replace(/[-_/]+$/, '')));
  out.delete('');
  return [...out];
}

/**
 * Номер договора в тексте: «Договор(у) [поставки] № 266 М4 от …», узбекское «Шартнома №№54».
 * Короткий суффикс через пробел («266 М4») — часть номера, если сразу за ним идёт «от»/«dan» (дата).
 */
export function contractNoRe(gap = 60) {
  return new RegExp(`(?:договор|контракт|шартнома|shartnoma)[а-яёa-z']*[^№\\n]{0,${gap}}(?:№\\s*)+([0-9A-Za-zА-Яа-яЁё][0-9A-Za-zА-Яа-яЁё\\-/_]*(?:\\s+[0-9A-Za-zА-Яа-яЁё]{1,4}(?=\\s+(?:от|dan)(?![а-яёa-z])))?)`, 'gi');
}

/**
 * Спецификация (приложение) в номере реестра или в тексте файла: «Спецификация 16 от 22.09.2026г Договор №131»,
 * «Cпецификация №25 от 16.11.2026» (C латинская), сокращения «СПЕЦ №3 от 30.07.2026», «Спец 21 от 11,08,2026», «Спец-я №1», «Спец.№1», «Спец-000001\02\2026», «Приложение № 30 к Договору № 131», «СПЕЦИФИКАЦИЯ № 1 от 03.12.2026 года».
 * Дата — YYYY-MM-DD (год «26» → 2026), если указана сразу после номера.
 */
export function specOf(raw: string | null | undefined): { no: string; date: string | null } | null {
  if (!raw) return null;
  // Номер: «30», «00КА-046933», «ЦАЦБ-003023», «000001\02\2026» (и «Спец-000001\02\2026», «№Спец-000008\08\2026»)
  const m = /(?:[CС]пецификаци[яиюей]|[CС]пец(?:-я(?![а-яё])|\.)?(?![а-яёa-z])|приложени[еяюи]|ilova|илова)[\s№:-]*(?:[CС]пец-)?(\d[0-9A-Za-zА-Яа-яЁё]{0,10}(?:[\\/-][0-9A-Za-zА-Яа-яЁё]+)*|[A-Za-zА-Яа-яЁё]{1,6}-\d+)(?:\s*(?:от|dan|дан)?\s*(\d{1,2})[.,/](\d{1,2})[.,/](\d{2}(?:\d{2})?)(?!\d))?/i.exec(raw);
  if (!m) return null;
  const no = m[1]!.toLowerCase().replace(/^0+(?=\d+(?:[\\/-]|$))/, '');
  const y = m[4] ? (m[4].length === 2 ? `20${m[4]}` : m[4]) : null;
  if (y) return { no, date: `${y}-${m[3]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}` };
  // «от 6 ноября 2026г.»
  const w = /^\s*(?:от|дан|dan)\s*(\d{1,2})\s+(январ|феврал|март|апрел|ма[яй]|июн|июл|август|сентябр|октябр|ноябр|декабр)[а-яё]*\s+(\d{4})/i.exec(raw.slice(m.index + m[0].length, m.index + m[0].length + 40));
  const mi = w ? ['январ', 'феврал', 'март', 'апрел', 'ма', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'].findIndex((k) => w[2]!.toLowerCase().startsWith(k)) : -1;
  return { no, date: w && mi >= 0 ? `${w[3]}-${String(mi + 1).padStart(2, '0')}-${w[1]!.padStart(2, '0')}` : null };
}

/** Номер для показа: «Договор №170» → «170» (в тексте уже есть «Договор №»). */
export function shownContractNo(raw: string | null | undefined): string {
  return (raw ?? '').replace(/^\s*(?:договор|контракт|шартнома)[а-яё]*\s*/i, '').replace(/^№\s*/, '').trim();
}

/** Заголовок договора для бота: «Договор №230 от 11.12.2026»; спецификация — как в реестре, в одну строку, без второй даты. */
export function contractTitle(number: string | null | undefined, date?: Date | null): string {
  const shown = shownContractNo(number).replace(/\s+/g, ' ');
  const head = /^(?:[CС]пец|приложени|сч[её]т|договор|контракт)/i.test(shown) ? shown : `Договор №${shown}`;
  return `${head}${date && !numberHasDate(shown) ? ` от ${fmtDateRu(date.toISOString().slice(0, 10))}` : ''}`;
}

/** В номере уже есть дата («871 от 12.12.2026», «834 от 24,11,2026», «8695М от 25 Ноября 2026 г.») — вторую не добавляем. */
export const numberHasDate = (shown: string) => /(?:^|\s)(?:от|dan)\s*[«"]?\s*\d/i.test(shown) || /\d{1,2}[./,]\d{1,2}[./,]\d{2,4}/.test(shown);
const INN_IN_NAME = /[\s,;]*(?:ИНН|СТИР|INN|STIR)(?:\s*\/\s*(?:СТИР|STIR))?[:\s№]*(\d{3}\s?\d{3}\s?\d{3})(?!\d)/gi;
/** «ООО «Alfa-Metiz» ИНН 206569319» → название без ИНН и сам ИНН (чтобы в записке он был один раз, отдельной строкой). */
export function splitSupplierInn(name: string, inn?: string | null): { name: string; inn: string | null } {
  const found = [...name.matchAll(INN_IN_NAME)].map((m) => m[1]!.replace(/\s/g, ''));
  const clean = name.replace(INN_IN_NAME, '').replace(/\s{2,}/g, ' ').trim() || name;
  return { name: clean, inn: inn || found[0] || null };
}

export interface MemoProfile { name: string | null; phone: string | null; prefix: string; next: number | null; nextNumber: string | null; complete: boolean; suggestName: string }

const bad = (message: string) => new BadRequestException(message);

/** ФИО для поля «Ответственный»: 2–60 символов, буквы. */
export function checkMemoName(raw: string): string {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (s.length < 2 || s.length > 60 || !/\p{L}/u.test(s)) throw bad('Напишите ФИО, например: Адилов Юсуф');
  return s;
}

/** Рабочий телефон: узбекский номер приводится к виду «+998 90 123 45 67», другой — как написан (7–15 цифр). */
export function checkPhone(raw: string): string {
  const d = raw.replace(/\D/g, '');
  const uz = d.length === 9 ? d : d.length === 12 && d.startsWith('998') ? d.slice(3) : null;
  if (uz) return `+998 ${uz.slice(0, 2)} ${uz.slice(2, 5)} ${uz.slice(5, 7)} ${uz.slice(7)}`;
  if (d.length < 7 || d.length > 15) throw bad('Напишите рабочий телефон, например: +998 90 123 45 67');
  return raw.replace(/\s+/g, ' ').trim().slice(0, 30);
}

/** «CO-3081» → префикс «CO-» и номер 3081 (с этого номера продолжатся записки сотрудника). */
export function parseMemoStart(raw: string): { prefix: string; seq: number } {
  const m = /^\s*(.{0,20}?)\s*(\d{1,7})\s*$/.exec(raw.replace(/\s+/g, ' '));
  const seq = m ? Number(m[2]) : 0;
  if (!m || seq < 1) throw bad('Напишите номер, с которого продолжить, например: CO-3081');
  return { prefix: m[1]!.toUpperCase().replace(/[^A-ZА-ЯЁ0-9\-/_.]/g, ''), seq };
}

// ───────── Сумма прописью ─────────

type Forms = [string, string, string];   // 1 / 2–4 / 5–20
const plural = (n: number, f: Forms) => { const a = n % 100, b = n % 10; return a >= 11 && a <= 19 ? f[2] : b === 1 ? f[0] : b >= 2 && b <= 4 ? f[1] : f[2]; };
const ONES_M = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const ONES_F = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const TEENS = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDREDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];
const triad = (n: number, fem: boolean) => {
  const h = Math.floor(n / 100), t = Math.floor((n % 100) / 10), o = n % 10;
  return [HUNDREDS[h], t === 1 ? TEENS[o] : TENS[t], t === 1 ? '' : (fem ? ONES_F : ONES_M)[o]].filter(Boolean).join(' ');
};
const SCALES: { forms: Forms; fem: boolean }[] = [
  { forms: ['тысяча', 'тысячи', 'тысяч'], fem: true },
  { forms: ['миллион', 'миллиона', 'миллионов'], fem: false },
  { forms: ['миллиард', 'миллиарда', 'миллиардов'], fem: false },
  { forms: ['триллион', 'триллиона', 'триллионов'], fem: false },
];
/** Целое число прописью (род единиц: fem — «одна», «две»). */
export function numberInWords(n: bigint, fem = false): string {
  if (n === 0n) return 'ноль';
  const parts: string[] = [];
  let i = -1;
  while (n > 0n) {
    const g = Number(n % 1000n); n /= 1000n;
    if (g) {
      if (i < 0) parts.unshift(triad(g, fem));
      else { const s = SCALES[i]!; parts.unshift(`${triad(g, s.fem)} ${plural(g, s.forms)}`); }
    }
    i++;
  }
  return parts.join(' ');
}
const CUR_WORDS: Record<string, { major: Forms; minor: Forms; fem: boolean; minorFem: boolean }> = {
  UZS: { major: ['сум', 'сум', 'сум'], minor: ['тийин', 'тийин', 'тийин'], fem: false, minorFem: false },
  USD: { major: ['доллар США', 'доллара США', 'долларов США'], minor: ['цент', 'цента', 'центов'], fem: false, minorFem: false },
  EUR: { major: ['евро', 'евро', 'евро'], minor: ['цент', 'цента', 'центов'], fem: false, minorFem: false },
  RUB: { major: ['рубль', 'рубля', 'рублей'], minor: ['копейка', 'копейки', 'копеек'], fem: false, minorFem: true },
};
/** «7 269 800.00 UZS» → «Семь миллионов двести шестьдесят девять тысяч восемьсот сум 00 тийин». */
export function amountInWords(amount: Dec | string, currency: string): string {
  const s = dec(amount.toString()).abs().toFixed(2);
  const [int, frac] = s.split('.') as [string, string];
  const w = CUR_WORDS[currency] ?? { major: [currency, currency, currency] as Forms, minor: ['', '', ''] as Forms, fem: false, minorFem: false };
  const n = BigInt(int), last = Number(n % 100n);
  const words = numberInWords(n, w.fem);
  const minor = w.minor[0] ? ` ${frac} ${plural(Number(frac), w.minor)}` : '';
  return `${words[0]!.toUpperCase()}${words.slice(1)} ${plural(last, w.major)}${minor}`;
}

/**
 * Ячейка «Договор» в служебной записке: «ДОГ №871 от 12.12.2026.». Спецификация, приложение или счёт уже названы в номере
 * («Спецификация №1 к договору №1520 от 13.08.2025») — пишутся как есть, без «ДОГ №» впереди. Дата — только если её нет в номере.
 */
export function memoContractCell(number: string | null | undefined, date?: Date | null): string {
  const no = shownContractNo(number).replace(/\s+/g, ' ');
  const d = date && !numberHasDate(no) ? ` от ${fmtDateRu(date.toISOString().slice(0, 10))}.` : '';
  return /^(?:[CС]пец|приложени|сч[её]т|договор|контракт)/i.test(no) ? `${no}${d}` : `ДОГ №${no || '—'}${d}`;
}
