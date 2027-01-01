/**
 * Товары из таблицы договора/спецификации (для истории цен): «1 Азот газообразный м3 64 20 160.00 1 290 240.00».
 * Строка таблицы — номер, название, единица, количество, цена, сумма. Разряды чисел разделены пробелами, поэтому
 * «2 450 000,00 900 000,00» читается неоднозначно — берём разбиение, при котором количество × цена = сумма.
 * Ячейки DOCX-таблицы идут отдельными строками («1», «Тепловая пушка», «шт», «2», «450 000,00», …) — строки склеиваются.
 */
export interface ItemRow { name: string; unit: string | null; qty: string | null; price: string; amount: string | null }

const UNIT = String.raw`(?:шт|штук[аи]?|кг|тн|т|тонн[аы]?|м|м2|м3|м²|м³|кв\.?\s*м|пог\.?\s*м|п\.?\s*м|метр|компл|комплект|упак|уп|рул|рулон|лист|л|литр|пар[аы]?|набор|дона|қоп|kg|dona|litr|tonna|metr|kompl)`;
const UNIT_AT = new RegExp(String.raw`(?:^|\s)(${UNIT})\.?\s+(?=\d)`, 'giu');
const TOTAL = /^\s*(?:итого|всего|жами|jami|umumiy)/i;

/** Название для группировки цен: без регистра, кавычек, лишних пробелов; «3x2,5» = «3х2.5». */
export function itemKey(name: string): string {
  return name.toLowerCase().replace(/ё/g, 'е').replace(/[«»"“”'`]/g, '').replace(/(\d)\s*[xх×*]\s*(\d)/g, '$1х$2').replace(/(\d),(\d)/g, '$1.$2')
    .replace(/[,;:]+/g, ' ').replace(/\s+/g, ' ').replace(/[\s.\-–—]+$/, '').trim();
}

const num = (s: string) => { const v = Number(s.replace(/\s/g, '').replace(',', '.')); return Number.isFinite(v) ? v : NaN; };

/** Все способы прочитать начало последовательности токенов как число: «2», «2 450», «2 450 000,00». */
function numbersAt(tokens: string[], i: number): { value: number; text: string; next: number }[] {
  const out: { value: number; text: string; next: number }[] = [];
  const first = tokens[i];
  if (!first || !/^\d+(?:[.,]\d+)?$/.test(first)) return out;
  let text = first;
  out.push({ value: num(text), text, next: i + 1 });
  if (/[.,]/.test(first) || first.length > 3) return out;
  for (let j = i + 1; j < tokens.length; j++) {
    if (!/^\d{3}(?:[.,]\d+)?$/.test(tokens[j]!)) break;
    text += ` ${tokens[j]}`;
    out.push({ value: num(text), text, next: j + 1 });
    if (/[.,]/.test(tokens[j]!)) break;
  }
  return out;
}

/**
 * Количество, цена и сумма из хвоста строки после единицы: разбиения, где количество × цена ≈ сумма.
 * Из подходящих — то, где цена и сумма с копейками («450 000,00», а не «450») и между ними нет пропущенных чисел.
 */
function triple(tail: string): { qty: number; price: number; amount: number } | null {
  const tokens: string[] = [];
  for (const t of tail.trim().split(/\s+/)) { if (!/^\d+(?:[.,]\d+)?$/.test(t)) break; tokens.push(t); }
  const dec = (t: string) => /[.,]\d+$/.test(t);
  let best: { qty: number; price: number; amount: number; score: number } | null = null;
  for (const q of numbersAt(tokens, 0)) {
    if (!(q.value > 0)) continue;
    for (const p of numbersAt(tokens, q.next)) {
      if (!(p.value > 0)) continue;
      // сумма — следующее число; иногда между ценой и суммой графы НДС — смотрим ещё две позиции дальше
      let at = p.next;
      for (let k = 0; k < 3 && at < tokens.length; k++) {
        const amounts = numbersAt(tokens, at);
        for (const a of amounts) {
          if (!(a.value > 0) || Math.abs(q.value * p.value - a.value) > Math.max(1, a.value * 0.005)) continue;
          const score = (dec(p.text) ? 2 : 0) + (dec(a.text) ? 2 : 0) - k - (/^0/.test(tokens[at]!) ? 5 : 0);
          if (!best || score > best.score) best = { qty: q.value, price: p.value, amount: a.value, score };
        }
        // следующая позиция — после самого длинного числа, но не с «хвоста» вида «000,00»
        at = amounts.at(-1)?.next ?? at + 1;
        while (at < tokens.length && /^\d{3}(?:[.,]\d+)?$/.test(tokens[at]!) && /^0/.test(tokens[at]!)) at++;
      }
    }
  }
  return best && { qty: best.qty, price: best.price, amount: best.amount };
}

function parseRow(joined: string, pos: number): ItemRow | null {
  const body = joined.replace(new RegExp(String.raw`^\s*${pos}[.)]?\s*`), '');
  for (const m of body.matchAll(UNIT_AT)) {
    const t = triple(body.slice(m.index! + m[0].length));
    if (!t) continue;
    const name = body.slice(0, m.index!).replace(/^\d{8,}\s*[-–—]?\s*/, '').replace(/\s+\d{8,}\s*$/, '').replace(/\s+/g, ' ').replace(/[\s,;:\-–—]+$/, '').trim();
    if (name.length < 2 || !/\p{L}/u.test(name)) return null;
    return { name: name.slice(0, 300), unit: m[1]!.toLowerCase(), qty: String(t.qty), price: t.price.toFixed(2), amount: t.amount.toFixed(2) };
  }
  return null;
}

const rowStart = (lines: string[], i: number, pos: number) =>
  new RegExp(String.raw`^\s*${pos}[.)]?\s+\p{L}`, 'u').test(lines[i]!) || (new RegExp(String.raw`^\s*${pos}[.)]?\s*$`).test(lines[i]!) && /^\s*\p{L}/u.test(lines[i + 1] ?? ''));

export function parseItems(text: string): ItemRow[] {
  const lines = text.replace(/\u00a0/g, ' ').split('\n').map((l) => l.replace(/[ \t]+/g, ' '));
  for (let s = 0; s < lines.length; s++) {
    if (!rowStart(lines, s, 1)) continue;
    const rows: ItemRow[] = [];
    let i = s, pos = 1;
    while (i < lines.length && rows.length < 200) {
      let joined = '', got: ItemRow | null = null, k = i;
      for (; k < Math.min(lines.length, i + 10); k++) {
        if (k > i && (TOTAL.test(lines[k]!) || rowStart(lines, k, pos + 1) || rowStart(lines, k, pos))) break;
        joined += ` ${lines[k]}`;
        got = parseRow(joined, pos);
        if (got) break;
      }
      if (!got) break;
      rows.push(got);
      // пропускаем остаток строки таблицы (НДС, итог строки) до следующей строки или «Итого»
      let n = k + 1;
      while (n < lines.length && n < k + 12 && !rowStart(lines, n, pos + 1) && !TOTAL.test(lines[n]!)) n++;
      if (n >= lines.length || !rowStart(lines, n, pos + 1)) break;
      i = n; pos++;
    }
    if (rows.length) return rows;
  }
  return [];
}
