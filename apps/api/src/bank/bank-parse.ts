import { createHash } from 'node:crypto';
import type { Cell, SheetData } from '@pf/shared/import';

export interface BankRow { rowNumber: number; date: string; amount: string; counterparty: string | null; inn: string | null; purpose: string | null; docNo: string | null; fingerprint: string }
export interface ParsedStatement { sheet: string; rows: BankRow[]; skippedIncoming: number; accountNo: string | null; periodFrom: string | null; periodTo: string | null; columns: Record<string, string> }

const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е').replace(/[\s ]+/g, ' ').trim();
const text = (c: Cell): string => (c.kind === 'empty' || c.value === null ? '' : c.value instanceof Date ? c.value.toISOString().slice(0, 10) : String(c.value)).replace(/\s+/g, ' ').trim();

/** Заголовки колонок в выписках банков Узбекистана (рус/узб/англ). Порядок важен: первое совпадение побеждает. */
const HEAD: [key: string, re: RegExp][] = [
  ['date', /^(дата( (операции|проводки|документа|валютирования))?|sana|date|operation date)$|^дата\b/],
  ['debit', /дебет|расход|списани|chiqim|debit|обороты? по дебету/],
  ['credit', /кредит|приход|поступлени|kirim|credit|обороты? по кредиту/],
  ['amount', /^(сумма|summa|amount)\b/],
  ['inn', /(^|\W)(инн|stir|inn|tin)(\W|$)/],
  ['purpose', /назначени|maqsad|purpose|описание|детали|содержание/],
  ['docNo', /(№|номер)\s*(док|п\/п|платеж)|^№$|hujjat|doc(ument)? ?(no|number|№)/],
  ['counterparty', /наименовани|получател|плательщик|контрагент|корреспондент|nomi|oluvchi|to'lovchi|beneficiary|counterparty|payee/],
];

/** «1 234 567,89» / «1,234,567.89» / «-500» → «1234567.89»; не число — null. */
export function parseAmount(v: Cell): number | null {
  if (v.kind === 'number' && typeof v.value === 'number') return v.value;
  let s = text(v).replace(/[\s ']/g, '').replace(/(uzs|сум|so'm|usd|eur|rub)$/i, '');
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || s.startsWith('-');
  s = s.replace(/[()+-]/g, '');
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (s.includes(',')) s = /,\d{1,2}$/.test(s) ? s.replace(/,(?=\d{3}(\D|$))/g, '').replace(',', '.') : s.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return neg ? -n : n;
}

export function parseDate(v: Cell): string | null {
  if (v.kind === 'date' && v.value instanceof Date) return v.value.toISOString().slice(0, 10);
  const s = text(v);
  let m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})/.exec(s);
  if (m) { const y = m[3]!.length === 2 ? `20${m[3]}` : m[3]; return `${y}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`; }
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  if (v.kind === 'number' && typeof v.value === 'number' && v.value > 30000 && v.value < 80000) return new Date(Date.UTC(1899, 11, 30) + v.value * 86400_000).toISOString().slice(0, 10); // серийная дата Excel
  return null;
}

/** Ищем строку заголовков в первых 40 строках: нужна дата и хотя бы одна денежная колонка. */
function findHeader(sh: SheetData) {
  for (let r = 1; r <= Math.min(40, sh.rowCount); r++) {
    const cols: Record<string, number> = {}, names: Record<string, string> = {};
    for (let c = 1; c <= Math.min(sh.colCount, 60); c++) {
      const t = norm(text(sh.cell(r, c)));
      if (!t || t.length > 80) continue;
      for (const [k, re] of HEAD) if (!(k in cols) && re.test(t)) { cols[k] = c; names[k] = text(sh.cell(r, c)); break; }
    }
    if ('date' in cols && ('debit' in cols || 'amount' in cols)) return { row: r, cols, names };
    // шапка в две строки: «Дата | … | Обороты» и ниже «Дебет | Кредит»
    if ('date' in cols && r < sh.rowCount) {
      for (let c = 1; c <= Math.min(sh.colCount, 60); c++) {
        const t = norm(text(sh.cell(r + 1, c)));
        for (const k of ['debit', 'credit', 'amount', 'docNo', 'inn', 'counterparty']) {
          const re = HEAD.find((x) => x[0] === k)![1];
          if (!(k in cols) && t && re.test(t)) { cols[k] = c; names[k] = text(sh.cell(r + 1, c)); break; }
        }
      }
      if ('debit' in cols || 'amount' in cols) return { row: r + 1, cols, names };
    }
  }
  return null;
}

/**
 * Разбор выписки: берём только списания (дебет > 0, или отрицательная «Сумма» при единой колонке).
 * Двухуровневые заголовки «Обороты: Дебет | Кредит» тоже находятся (ищем по каждой строке шапки).
 */
export function parseStatement(sheets: SheetData[]): ParsedStatement {
  for (const sh of sheets) {
    const h = findHeader(sh);
    if (!h) continue;
    // номер счёта и период — из шапки над таблицей, если есть
    let accountNo: string | null = null;
    for (let r = 1; r < h.row && !accountNo; r++) for (let c = 1; c <= Math.min(sh.colCount, 20); c++) { const m = /(\d{20})/.exec(text(sh.cell(r, c))); if (m) { accountNo = m[1]!; break; } }
    const rows: BankRow[] = [];
    let skippedIncoming = 0;
    for (let r = h.row + 1; r <= sh.rowCount; r++) {
      const date = parseDate(sh.cell(r, h.cols.date!));
      if (!date) continue;
      let amount: number | null = null;
      if (h.cols.debit) {
        const d = parseAmount(sh.cell(r, h.cols.debit));
        if (d && d > 0) amount = d;
        else { const c = h.cols.credit ? parseAmount(sh.cell(r, h.cols.credit)) : null; if (c && c > 0) skippedIncoming++; continue; }
      } else {
        const a = parseAmount(sh.cell(r, h.cols.amount!));
        if (a === null || a === 0) continue;
        if (a > 0 && !h.cols.credit) { skippedIncoming++; continue; } // единая колонка: списания со знаком минус
        amount = Math.abs(a);
      }
      const get = (k: string) => (h.cols[k] ? text(sh.cell(r, h.cols[k]!)) || null : null);
      const purpose = get('purpose'), counterparty = get('counterparty');
      const inn = (get('inn') ?? '').replace(/\D/g, '') || (/(?:инн|stir|inn)\D{0,3}(\d{9})/i.exec(`${counterparty ?? ''} ${purpose ?? ''}`)?.[1] ?? null);
      const amt = amount.toFixed(2), docNo = get('docNo');
      const fingerprint = createHash('sha256').update([date, amt, docNo ?? '', inn ?? '', norm(purpose ?? '').slice(0, 200)].join('|')).digest('hex');
      rows.push({ rowNumber: r, date, amount: amt, counterparty, inn: inn && inn.length >= 9 ? inn : null, purpose, docNo, fingerprint });
    }
    if (!rows.length && !skippedIncoming) continue;
    const dates = rows.map((x) => x.date).sort();
    return { sheet: sh.name, rows, skippedIncoming, accountNo, periodFrom: dates[0] ?? null, periodTo: dates.at(-1) ?? null, columns: h.names };
  }
  throw new Error('Не найдена таблица операций: нужны колонки «Дата» и «Дебет» (или «Сумма»). Загрузите выписку в формате Excel из банк-клиента.');
}

/** Ядро номера договора для поиска в назначении платежа: «Л-12 от 01.03.2026» → «л-12»; «№ 45/2026» → «45/2026». */
export function contractCore(number: string | null): string | null {
  if (!number) return null;
  const s = norm(number).replace(/^(договор|контракт|dogovor|shartnoma)\s*/, '').replace(/^№\s*/, '');
  const core = s.split(/\s+от\s+|\s+dan\s+|\s+from\s+/)[0]!.replace(/^№\s*/, '').trim();
  return core.length >= 2 && /\d/.test(core) ? core : null;
}

/** Номер договора упомянут в назначении как отдельный токен (а не часть другого числа). */
export function purposeMentions(purpose: string | null, core: string) {
  if (!purpose) return false;
  const p = norm(purpose), esc = core.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}([^\\p{L}\\p{N}]|$)`, 'u').test(p);
}
