/**
 * Исполнители пишутся в таблице по-разному: «Миракмал» и «Миракмал.», лишние пробелы, регистр.
 * executorKey — ключ для сравнения и группировки; executorLabel — аккуратное написание для показа.
 * Разные люди («Довуд» и «Довудбек», «Музаффар импорт» и «Музаффар местный») НЕ объединяются: только написание одного и того же.
 */
export function executorLabel(raw: string | null | undefined): string {
  const clean = (t: string) => t.replace(/\s+/g, ' ').trim().replace(/^[.,;:\s]+|[.,;:\s]+$/g, '');
  // «Миракмал. / Музаффар» — у каждой части убираем точку и лишние пробелы
  return (raw ?? '').split('/').map(clean).filter(Boolean).join(' / ');
}
export function executorKey(raw: string | null | undefined): string {
  return executorLabel(raw).toLocaleLowerCase('ru').replace(/ё/g, 'е');
}
/** Уникальные исполнители: для каждого ключа — самое частое написание. */
export function uniqueExecutors(list: (string | null | undefined)[]): string[] {
  const byKey = new Map<string, Map<string, number>>();
  for (const raw of list) {
    const label = executorLabel(raw);
    if (!label) continue;
    const k = executorKey(label);
    const m = byKey.get(k) ?? new Map<string, number>();
    m.set(label, (m.get(label) ?? 0) + 1);
    byKey.set(k, m);
  }
  return [...byKey.values()].map((m) => [...m].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0]![0]).sort((a, b) => a.localeCompare(b, 'ru'));
}
