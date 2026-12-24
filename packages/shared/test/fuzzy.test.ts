import { describe, expect, it } from 'vitest';
import { fuzzyFilter, fuzzyMatch, swapLayout, textContains } from '../src/fuzzy';

const sups = ['Sharif-Steel', 'ООО «ШАРИФ СТИЛ»', 'TEST-ELECTRO OK', 'Ташкент Цемент', 'Steel Line LLC', 'ООО Краска-Плюс'];

describe('умный поиск', () => {
  it('раскладка', () => {
    expect(swapLayout('Ырфкша Ыеууд')).toBe('sharif steel');
    expect(swapLayout('Ifhba cnbk')).toBe('шариф стил');
  });
  it.each(['Шариф стил', 'Sharif Steel', 'Ырфкша Ыеууд', 'Ifhba cnbk', 'шариф', 'SHARIFSTEEL', 'шарифстил'])('«%s» находит Sharif-Steel', (q) => {
    const r = fuzzyFilter(sups, q, (s) => [s]);
    expect(r).toContain('Sharif-Steel');
    expect(r).toContain('ООО «ШАРИФ СТИЛ»');
    expect(r).not.toContain('TEST-ELECTRO OK');
    expect(r).not.toContain('Steel Line LLC');
  });
  it('по звучанию и транслиту', () => {
    expect(fuzzyMatch('электро', 'TEST-ELECTRO OK')).toBe(true);
    expect(fuzzyMatch('toshkent', 'Ташкент Цемент')).toBe(true);
    expect(fuzzyMatch('cement', 'Ташкент Цемент')).toBe(true);
    expect(fuzzyMatch('краской', 'ООО Краска-Плюс')).toBe(true);
    expect(fuzzyMatch('стил', 'TEST-ELECTRO OK')).toBe(false);
    expect(fuzzyMatch('Тестов', 'TESTOV ALI VALIYEVICH')).toBe(true);   // фамилия на «-ов»: окончание не отрезается насовсем
    expect(fuzzyMatch('Testov', 'ТЕСТОВ АЛИ')).toBe(true);
  });
  it('числа и номера', () => {
    expect(fuzzyFilter(['Договор 131', 'Договор 96'], '131', (s) => [s])).toEqual(['Договор 131']);
    expect(fuzzyMatch('ЦАЦБ-003023', 'Спецификация № ЦАЦБ-003023')).toBe(true);
  });
  it('другая раскладка — только если как написано ничего не нашлось; сортировка', () => {
    expect(fuzzyFilter(['abc', 'Steel Line LLC', 'Sharif-Steel'], 'sharif steel', (s) => [s], { sort: true })).toEqual(['Sharif-Steel']);
    expect(fuzzyFilter(['Stil group', 'Steel Line'], 'steel', (s) => [s], { sort: true })).toEqual(['Steel Line', 'Stil group']);
    expect(fuzzyFilter(sups, '', (s) => [s])).toEqual(sups);
  });

  it('любая раскладка и алфавит: Спартак = Spartak = Cgfhnfr = Ызфкефл', () => {
    const list = ['ООО «СПАРТАК»', 'Spartak Trade LLC', 'Sharif-Steel', 'ООО Краска-Плюс'];
    for (const q of ['Спартак', 'Spartak', 'Cgfhnfr', 'Ызфкефл', 'спартак', 'SPARTAK']) {
      expect(fuzzyFilter(list, q, (s) => [s]), q).toEqual(['ООО «СПАРТАК»', 'Spartak Trade LLC']);
      expect(fuzzyMatch(q, 'ООО «СПАРТАК»'), q).toBe(true);
      expect(fuzzyMatch(q, 'Spartak Trade LLC'), q).toBe(true);
    }
  });

  it('строгий фильтр textContains: алфавит и раскладка, но без «по звучанию»', () => {
    for (const q of ['Петров', 'Petrov', 'Gtnhjd', 'Зуекщм', 'петр']) expect(textContains(q, 'Петров Иван'), q).toBe(true);
    for (const q of ['Спартак', 'Spartak', 'Cgfhnfr', 'Ызфкефл']) expect(textContains(q, 'Склад Спартак'), q).toBe(true);
    expect(textContains('PRJ-A', 'PRJ-B')).toBe(false);
    expect(textContains('PRJ-A', 'PRJ-A')).toBe(true);
    expect(textContains('Сидоров', 'Петров')).toBe(false);
    expect(textContains('x', null)).toBe(false);
  });
});
