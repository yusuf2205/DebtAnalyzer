/**
 * «Умный» поиск: пользователь может написать название как угодно —
 *  - кириллицей или латиницей: «Шариф» = «Sharif», «Тошкент» = «Toshkent»;
 *  - по звучанию: «стил» = «steel», «Электро» = «Electro», «Ташкент» = «Toshkent»;
 *  - в любой форме слова: «краской» = «краска»;
 *  - в неверной раскладке клавиатуры: «Ырфкша Ыеууд» = «Sharif Steel», «Ifhba cnbk» = «Шариф стил».
 * Каждое слово запроса должно найтись в тексте (в любом из этих видов).
 */

const RU = 'йцукенгшщзхъфывапролджэячсмитьбюё';
const EN = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
const RU2EN = new Map([...RU].map((c, i) => [c, EN[i]!]));
const EN2RU = new Map([...EN].map((c, i) => [c, RU[i]!]));

/** Текст, набранный не в той раскладке: «ырфкша» → «sharif», «ifhba» → «шариф». */
export function swapLayout(s: string): string {
  const t = s.toLowerCase();
  const cyr = (t.match(/[а-яё]/g) ?? []).length, lat = (t.match(/[a-z]/g) ?? []).length;
  const map = cyr >= lat ? RU2EN : EN2RU;
  return [...t].map((c) => map.get(c) ?? c).join('');
}

const CYR: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya',
  ў: 'o', қ: 'q', ғ: 'g', ҳ: 'h', і: 'i', ә: 'a', ө: 'o', ү: 'u', ң: 'n',
};

/** Слова латиницей, без знаков: «Шариф-Стил» → ['sharif', 'stil'], «O‘zbek» → ['ozbek']. */
export function latinWords(s: string): string[] {
  return [...s.toLowerCase()].map((c) => CYR[c] ?? c).join('').replace(/[ʻʼ’‘`']/g, '').split(/[^a-z0-9]+/).filter(Boolean);
}

/** «Скелет» слова по звучанию: без гласных, похожие согласные сведены («steel» и «стил» → «stl»). */
export function skeleton(latinWord: string): string {
  return latinWord
    .replace(/ch/g, 'C').replace(/sh/g, 'S').replace(/zh/g, 'j').replace(/kh/g, 'h').replace(/ph/g, 'f').replace(/dj/g, 'j')
    .replace(/c(?=[eiy])/g, 's').replace(/ts/g, 's').replace(/[qc]/g, 'k').replace(/x/g, 'h').replace(/w/g, 'v')
    .replace(/[aeiouy]/g, '')
    .replace(/(.)\1+/g, '$1');
}

/** Русское слово без окончания: «краской» → «краск» (короткие слова и числа не меняются). */
function stem(w: string): string {
  return /^[а-яё]{5,}$/.test(w) ? w.replace(/(ами|ями|ов|ев|ой|ей|ом|ем|ам|ям|ах|ях|ую|юю|ая|яя|ые|ие|ый|ий|ое|ее|[аяыиоеуюьй])$/, '') : w;
}

export interface Haystack { lat: string; compact: string; skel: string; cskel: string }
/** Подготовка текста, в котором ищем (один раз на строку). */
export function haystack(...parts: (string | null | undefined)[]): Haystack {
  const words = latinWords(parts.filter(Boolean).join(' '));
  return { lat: words.join(' '), compact: words.join(''), skel: words.map(skeleton).join(' '), cskel: skeleton(words.join('')) };
}

type QForm = { lat: string; skel: string };
/** Слово запроса: как написано и без окончания («краской» → «краск»; фамилия «Тайпов» — и как есть, и «Тайп»). */
type QWord = QForm[];
function queryWords(q: string): QWord[] {
  const form = (w: string): QForm | null => { const lat = latinWords(w).join(''); return lat ? { lat, skel: skeleton(lat) } : null; };
  return q.toLowerCase().split(/[\s,;]+/).filter(Boolean).slice(0, 6)
    .map((w) => [form(w), stem(w) !== w ? form(stem(w)) : null].filter((f): f is QForm => !!f)).filter((f) => f.length > 0);
}

/** 0 — не подходит; больше — точнее (буквами > по звучанию). */
function score(words: QWord[], h: Haystack): number {
  if (!words.length) return 0;
  let s = 0;
  for (const forms of words) {
    let best = 0;
    for (const w of forms) {
      if (h.lat.includes(w.lat) || (w.lat.length >= 4 && h.compact.includes(w.lat))) best = Math.max(best, 3);
      else if (w.skel.length >= 3 && h.skel.includes(w.skel)) best = Math.max(best, 1);
      else if (w.skel.length >= 5 && h.cskel.includes(w.skel)) best = Math.max(best, 1); // слитно: «шарифстил» = «Sharif Steel»
    }
    if (!best) return 0;
    s += best;
  }
  return s;
}

/**
 * Проверка одного текста: подходит ли он к запросу (как написан или в другой раскладке).
 * Для списков лучше fuzzyFilter: там другая раскладка пробуется, только если как написано — ничего не нашлось.
 */
export function fuzzyMatch(query: string, ...text: (string | null | undefined)[]): boolean {
  const h = haystack(...text);
  return score(queryWords(query), h) > 0 || score(queryWords(swapLayout(query)), h) > 0;
}

/**
 * Строгая проверка «содержит» без учёта алфавита и раскладки — для фильтров (проект, исполнитель):
 * «Петров» = «Petrov» = «Gtnhjd» = «Зуекщм», но без поиска по звучанию (PRJ-A ≠ PRJ-B).
 */
export function textContains(query: string, ...text: (string | null | undefined)[]): boolean {
  const joined = text.filter(Boolean).join(' ');
  if (!query.trim() || !joined) return false;
  if (joined.toLowerCase().includes(query.trim().toLowerCase())) return true;
  const hay = latinWords(joined).join('');
  return [query, swapLayout(query)].some((v) => { const w = latinWords(v).join(''); return !!w && hay.includes(w); });
}

/**
 * Отбор по запросу. Сначала — как написано (латиница/кириллица/по звучанию); если ничего — запрос в другой раскладке.
 * sort: true — лучшие совпадения первыми; иначе порядок списка сохраняется.
 */
export function fuzzyFilter<T>(items: T[], query: string, text: (x: T) => (string | null | undefined)[], opts: { sort?: boolean } = {}): T[] {
  if (!query.trim()) return items;
  const hays = items.map((x) => haystack(...text(x)));
  for (const q of [query, swapLayout(query)]) {
    const words = queryWords(q);
    const hit = items.map((x, i) => ({ x, i, s: score(words, hays[i]!) })).filter((r) => r.s > 0);
    if (hit.length) return (opts.sort ? hit.sort((a, b) => b.s - a.s || a.i - b.i) : hit).map((r) => r.x);
  }
  return [];
}
