import { dec, money, type Dec } from '@pf/shared';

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
  return raw.toLowerCase().replace(/^\s*(дог(овор)?\.?|контракт)\s*/i, '').replace(/[№#\s"'«».\-_]/g, '').replace(/[a-z]/g, (ch) => map[ch] ?? ch);
}

/**
 * Ключи номера договора из реестра: весь текст и номер после «договор(у) поставки №».
 * В таблице бывает «СПЕЦИФИКАЦИЯ № 1 от 12.11.2026 к договору поставки № 1589-8» — договор находится по «1589-8».
 */
export function contractNoKeys(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out = new Set<string>([normContractNo(raw)]);
  for (const m of raw.matchAll(/(?:договор|контракт)[а-яё]*[^№\n]{0,40}№\s*([0-9A-Za-zА-Яа-яЁё][0-9A-Za-zА-Яа-яЁё\-/_]*)/gi)) out.add(normContractNo(m[1]!.replace(/[-_/]+$/, '')));
  out.delete('');
  return [...out];
}

/** Номер для показа: «Договор №170» → «170» (в тексте уже есть «Договор №»). */
export function shownContractNo(raw: string | null | undefined): string {
  return (raw ?? '').replace(/^\s*(?:договор|контракт)[а-яё]*\s*/i, '').replace(/^№\s*/, '').trim();
}
