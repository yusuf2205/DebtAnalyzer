import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@prisma/client';
import JSZip from 'jszip';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { createECDH, randomBytes } from 'node:crypto';
import { checkAgainstText, docAmendment, docSpec, findAmount, parseContractText, parseFilename, parseSupplier, wordsToAmount } from '../src/memos/contract-extract';
import { memoContractCell, numberHasDate, specOf, splitSupplierInn } from '../src/memos/memo-format';
import { MemosService, specContractNo } from '../src/memos/memos.service';
import { parseDayRu } from '../src/memos/doc-bot.service';
const MemosServiceRef = () => MemosService;
import { encryptSecret } from '../src/google/google-client.service';
import { amountInWords, contractNoKeys, DEFAULT_TEMPLATE, shownContractNo, fmtAmount, memoNote, normContractNo, parseCustom, shortName, suggest } from '../src/memos/memo-format';

process.env.LOGIN_RATE_LIMIT = '1000';
process.env.TRUST_PROXY_HOPS = '0';

describe('служебная записка: расчёт суммы', () => {
  it('нет оплат, график 30/70 — предлагается 30 % (аванс), есть вариант «вся сумма»', () => {
    const s = suggest({ amount: '100000000', paid: '0', paymentEvents: 0, memos: 0, terms: [{ percent: 30, label: 'предоплата' }, { percent: 70 }] });
    expect(s.options.find((o) => o.recommended)).toMatchObject({ key: 'term', percent: '30', amount: '30000000.00', stage: 'ADVANCE' });
    expect(s.options.find((o) => o.key === 'rest')).toMatchObject({ amount: '100000000.00', stage: 'FULL', recommended: false });
  });
  it('одна оплата по графику 30/70 — второй этап последний: остаток, финальная', () => {
    const s = suggest({ amount: '249210000', paid: '57370100', paymentEvents: 1, memos: 0, terms: [{ percent: 30 }, { percent: 70 }] });
    expect(s.options).toHaveLength(1);
    expect(s.options[0]).toMatchObject({ key: 'rest', percent: '76.98', amount: '191839900.00', stage: 'FINAL', recommended: true });
  });
  it('уже платили 2 раза — весь остаток, даже если в графике есть ещё этапы', () => {
    const s = suggest({ amount: '1000', paid: '600', paymentEvents: 2, memos: 0, terms: [{ percent: 30 }, { percent: 30 }, { percent: 40 }] });
    expect(s.options).toEqual([expect.objectContaining({ key: 'rest', amount: '400.00', percent: '40.00', recommended: true })]);
  });
  it('график 30/30/40 после одной оплаты — промежуточная 30 %', () => {
    const s = suggest({ amount: '1000', paid: '300', paymentEvents: 1, memos: 0, terms: [{ percent: 30 }, { percent: 30 }, { percent: 40 }] });
    expect(s.options.find((o) => o.recommended)).toMatchObject({ key: 'term', amount: '300.00', stage: 'INTERIM' });
  });
  it('оплачен полностью — вариантов нет', () => {
    expect(suggest({ amount: '1000', paid: '1000', paymentEvents: 1, memos: 0 }).options).toEqual([]);
  });
  it('свой ввод: процент, сумма, больше остатка, мусор', () => {
    const s = { amount: '1000.00', remaining: '700.00', paidCount: 1 };
    expect(parseCustom('20%', s)).toEqual({ amount: '200.00', percent: '20.00', stage: 'INTERIM' });
    expect(parseCustom('12,5 %', s)).toMatchObject({ amount: '125.00', percent: '12.50' });
    expect(parseCustom('700', s)).toMatchObject({ amount: '700.00', percent: '70.00', stage: 'FINAL' });
    expect(parseCustom('1 000', s)).toHaveProperty('error');
    expect(parseCustom('сто', s)).toHaveProperty('error');
    expect(parseCustom('0%', s)).toHaveProperty('error');
  });
  it('формат: сумма с пробелами, примечание, короткое имя, номер договора', () => {
    expect(fmtAmount('191839900.00')).toBe('191 839 900');
    expect(fmtAmount('1500.5')).toBe('1 500,50');
    expect(memoNote('76.98', 'FINAL')).toBe('76.98 % оплата (Финальная)');
    expect(memoNote('30.00', 'ADVANCE')).toBe('30 % оплата (Аванс)');
    expect(shortName('Адилов Юсуф')).toBe('Адилов Ю');
    expect(normContractNo('ДОГ № 1241Ш.')).toBe(normContractNo('1241ш'));
    expect(normContractNo('A-15')).toBe(normContractNo('А-15')); // латиница и кириллица
  });
  it('разбор текста договора без ИИ', () => {
    const t = `ДОГОВОР ПОСТАВКИ № 1241Ш\nг. Ташкент «19» ноября 2026 г.\nООО "FERRUM METALL GROUP" ИНН 311692313, Поставщик, и СП ООО «NURA-HIGH-TECHNOLOGIES» ИНН 200000001, Покупатель\n` +
      `2. Общая сумма договора составляет 249 210 000,00 (двести сорок девять миллионов) сум с НДС.\n3. Порядок оплаты: 30% предоплата в течение 5 дней; оставшиеся 70% оплаты после поставки товара.`;
    const d = parseContractText(t, '200000001');
    expect(d).toMatchObject({ contractNumber: '1241Ш', contractDate: '2026-11-19', supplierInn: '311692313', amount: '249210000.00', currency: 'UZS' });
    expect(d.paymentTerms).toEqual([{ percent: 30, label: 'предоплата' }, { percent: 70, label: 'после поставки' }]);
  });
  it('товар из «Предмета договора» и «Наименования товара»; общие слова — не товар', () => {
    const g = (t: string) => parseContractText(t).goods;
    expect(g('1. Предмет договора: поставка краски водоэмульсионной.\n2. Общая сумма договора составляет 50 000 000 сум.')).toBe('Краски водоэмульсионной');
    expect(g('1. ПРЕДМЕТ ДОГОВОРА\n1.1. Поставщик обязуется поставить, а Покупатель принять и оплатить товар.\n1.2. Наименование товара: Кабель ВВГнг 3х2,5 — 500 м'))
      .toBe('Кабель ВВГнг 3х2,5 — 500 м');
    expect(g('1. Предмет договора\n1.1. Поставщик обязуется поставить Покупателю арматуру А500С ф12 (далее — Товар) в количестве согласно спецификации.\n1.2. Качество…'))
      .toBe('Арматуру А500С ф12');
    expect(g('1.1. По настоящему договору Поставщик обязуется передать в собственность Покупателя товар («Профнастил С-21 оцинкованный»), а Покупатель — принять его.')).toBe('Профнастил С-21 оцинкованный');
    expect(g('1. Предмет договора: Поставщик обязуется поставить товар согласно Спецификации (Приложение №1).\n2. Цена')).toBeNull();
    expect(g('ДОГОВОР № 5 без раздела о предмете')).toBeNull();
  });
  it('договор формата ««X» MChJ, именуемое «Поставщик»»: дата «« 3 » декабря», сумма и товар из спецификации', () => {
    const t = `ДОГОВОР ПОСТАВКИ № 1703-8\nг.Ташкент « 3 » декабря 2026 г.\n«SHARIF-STEEL» MChJ, именуемое в дальнейшем «Поставщик», в лице Шульга С.В., с\nодной стороны, и «Nura-High-Technologies» MCHJ Qk, именуемое в дальнейшем «Покупатель»,\n` +
      `1. ПРЕДМЕТ ДОГОВОРА\n1.1. Поставщик обязуется в порядке и на условиях, определенных настоящим Договором и\nприложениям к нему, передать в собственность Покупателю металлопрокат - далее Товар, а\nПокупатель обязуется принять Товар.\n` +
      `4.8. При предъявлении претензии Покупатель обязан указать наименование товара и его количество.\n` +
      `2.1. Общая сумма Договора определяется на основании счетов-фактур, согласованных и\nподписанных обеими Сторонами.\n2.5. Оплата Товара производится в виде 100% предоплаты на партию Товара.\n` +
      `ИНН: 305417250\nИНН: 308824313\nСПЕЦИФИКАЦИЯ № 1 от 03.12.2026 года\n№ Наименование изделия Ед.\nизм Кол-во\nЦена ед. с\nНДС\n(сум)\n1. Труба бесшовная СТ20 25х3 ГОСТ\n8732-78\nпог.\nм 200 36349 6490892,86 778907,14 7269800\n` +
      `ИТОГО: 6490892,86 778907,14 7269800\n2. Общая сумма спецификации Семь миллионов двести шестьдесят девять тысяч восемьсот сум 00 тийин\n2. Настоящая Спецификация составлена в двух экземплярах.`;
    expect(parseContractText(t, '308824313')).toMatchObject({
      contractNumber: '1703-8', contractDate: '2026-12-03', supplierName: '"SHARIF-STEEL" MChJ', supplierInn: '305417250',
      amount: '7269800', currency: 'UZS', goods: 'Труба бесшовная СТ20 25х3 ГОСТ 8732-78', paymentTerms: [{ percent: 100, label: 'предоплата' }],
    });
    expect(contractNoKeys('СПЕЦИФИКАЦИЯ № 1 от 12.11.2026 года\n к договору поставки № 1589-8')).toContain('15898');
    expect(shownContractNo('Договор №170')).toBe('170');
  });
  it('сумма прописью: рубли/копейки, доллары, сумы; род, падежи, 11–19, миллиарды', () => {
    expect(amountInWords('7269800', 'UZS')).toBe('Семь миллионов двести шестьдесят девять тысяч восемьсот сум 00 тийин');
    expect(amountInWords('12345', 'UZS')).toBe('Двенадцать тысяч триста сорок пять сум 00 тийин');
    expect(amountInWords('1001.5', 'USD')).toBe('Одна тысяча один доллар США 50 центов');
    expect(amountInWords('2', 'RUB')).toBe('Два рубля 00 копеек');
    expect(amountInWords('21.01', 'RUB')).toBe('Двадцать один рубль 01 копейка');
    expect(amountInWords('112', 'RUB')).toBe('Сто двенадцать рублей 00 копеек');
    expect(amountInWords('2000000000', 'EUR')).toBe('Два миллиарда евро 00 центов');
    expect(amountInWords('0', 'UZS')).toBe('Ноль сум 00 тийин');
  });

  it('ячейка «Договор» в записке: «ДОГ №» только у договора; спецификация и счёт — как названы, без повтора даты', () => {
    const d = new Date('2025-08-13T00:00:00Z');
    expect(memoContractCell('1241Ш', new Date('2026-11-19T00:00:00Z'))).toBe('ДОГ №1241Ш от 19.11.2026.');
    expect(memoContractCell('871 от 12.12.2026', d)).toBe('ДОГ №871 от 12.12.2026');
    expect(memoContractCell('Спецификация №1 к договору №1520 от 13.08.2025', d)).toBe('Спецификация №1 к договору №1520 от 13.08.2025');
    expect(memoContractCell('Cпецификация №1 к договору №П 354 от 23.12.2026', null)).toBe('Cпецификация №1 к договору №П 354 от 23.12.2026');
    expect(memoContractCell('Приложение № 30 к Договору № 131', d)).toBe('Приложение № 30 к Договору № 131 от 13.08.2025.');
    expect(memoContractCell(null, null)).toBe('ДОГ №—');
  });

  it('PDF из ЭДО со строками вперемешку: «Общая сумма:» пустая, сумма прописью отдельной строкой; строки таблицы оторваны от заголовка', () => {
    const t = 'Документ подписан:\n1\nИНН: 200000001\nНазвание документа Договор\nНомер и дата документа № 77 от 20.12.2026\nДоговор\nСтавка\n% Сумма\n' +
      '1 Ролик тестовый 80мм шт 10 50 000,00 500 000,00 12 60 000,00 560 000,00\n2 Электрод тестовый 3.2 шт 20 25 000,00 500 000,00 12 60 000,00 560 000,00\n' +
      '\\ 75 000,00 1 000 000,00 12 120 000,00 1 120 000,00\n2 .ПОРЯДОК И СРОКИ ПОСТАВКИ ПРОДУКЦИИ\nОдин миллион сто двадцать тысяч сум 00 тийин с НДС. (в т.ч. НДС - 120000)\n' +
      '№ Наименование товара Единица\nизмерения\nДОГОВОР № 77\nXK "TESTOV TRADE" именуемое в дальнейшем «Продавец»…\n1. ПРЕДМЕТ ДОГОВОРА\n1.1. «Продавец» обязуется поставить, а «Покупатель» оплатить и принять продукцию в количестве, ассортименте и по ценам, указанным ниже в спецификации:\nОбщая сумма:\nДиректор ____\n';
    expect(parseContractText(t)).toMatchObject({ contractNumber: '77', amount: '1120000.00', currency: 'UZS', goods: 'Ролик тестовый 80мм и др.' });
    expect(findAmount('Договор № 1\nДвенадцать тысяч сум 00 тийин')).toMatchObject({ amount: '12000' });   // цифрами нет — прописью
  });

  it('PDF из ЭДО: длинное название товара перенесено на вторую строку («… 230 В, 3» + «реж. вентилятор … шт 2 450 000,00»)', () => {
    const t = 'Документ подписан:\n1\nНазвание документа Договор\nНомер и дата документа № 78 от 21.12.2026\nДоговор\nСтавка\n% Сумма\n' +
      '1 Тепловая пушка ТЕСТ-3М (тепловентилятор), 230 В, 3\nреж. вентилятор, 1500/3000 Вт шт 2 450 000,00 900 000,00 12 108 000,00 1 008 000,00\n' +
      '\\ 450 000,00 900 000,00 12 108 000,00 1 008 000,00\nР/сч: 20200000000000000001\n«ПРОДАВЕЦ»\nДОГОВОР № 78\n1. ПРЕДМЕТ ДОГОВОРА\n' +
      '1.1. «Продавец» обязуется поставить, а «Покупатель» оплатить и принять продукцию в количестве, ассортименте и по ценам, указанным ниже в спецификации:\nОбщая сумма:\n' +
      'Один миллион восемь тысяч сум 00 тийин с НДС.\n№ Наименование товара Единица\nизмерения\n';
    expect(parseContractText(t)).toMatchObject({ contractNumber: '78', amount: '1008000.00', goods: 'Тепловая пушка ТЕСТ-3М (тепловентилятор), 230 В, 3 реж. вентилятор, 1500/3000 Вт' });
  });

  it('ИП: ПИНФЛ из 14 цифр берётся из протокола ЭДО и реквизитов («ИНН/ПИНФЛ: 9/14» в штампе подписи — не путает)', () => {
    const t = 'Документ подписан:\n1\nИНН/ПИНФЛ: 400000001/30000000000001\nфио: TESTOV TEST\nПРОТОКОЛ ПОДПИСАНИЯ ДОКУМЕНТА\nПоставщик TESTOV TEST TESTOVICH\nИНН 30000000000001\nАдрес г. Тест\n' +
      'Покупатель: "TEST BUYER" MCHJ\nИНН 300000009\nНазвание документа 16\nДОГОВОР № 16 от 29.12.2026\nОбщая сумма: 5 488 000 сум\n«ПРОДАВЕЦ» «ПОКУПАТЕЛЬ»\nИП «TESTOV TEST»\nР/С:20218000000000000001\nПИНФЛ: 30000000000001\nМФО: 00001\nИНН: 300000009\n';
    expect(parseContractText(t, '300000009')).toMatchObject({ contractNumber: '16', supplierInn: '30000000000001' });
    // без нашего ИНН в настройках — всё равно поставщик из протокола
    expect(parseContractText(t).supplierInn).toBe('30000000000001');
  });

  it('спецификация с суммой до тийинов: «3 740 400,02» не округляется; ответ ИИ («3740400», номер «П») сверяется с текстом документа', () => {
    const t = 'ПРИЛОЖЕНИЕ № 1.\nк Договору поставки № П 354 от «23» декабря 2026 г.\nСПЕЦИФИКАЦИЯ ТОВАРА, подлежащего поставке:\n№\nНаименование товара\nЕд. изм.\nЦена, сум\nСумма, сум\nНДС 12%\nСтоимость с НДС, сум\n1\nБлоки из пенопласта\nКуб. м\n8,64\n386 532,74\n3 339 642,87\n400 757,15 /\n3 740 400,02\n' +
      'Итого с НДС: 3 740 400,02 (три миллиона семьсот сорок тысяч четыреста сумов 02 тийин).\n';
    const text = parseContractText(t);
    expect(text).toMatchObject({ contractNumber: 'П 354', contractDate: '2026-12-23', amount: '3740400.02', currency: 'UZS', specNo: '1' });
    expect(parseContractText('Договор № 5 от 01.12.2026\nИтого с НДС: 1 000,02 (одна тысяча сумов 02 тийин).').currency).toBe('UZS');   // «сумов» — тоже UZS
    const ai = { ...text, contractNumber: 'П', amount: '3740400' };
    checkAgainstText(ai, text);
    expect(ai).toMatchObject({ contractNumber: 'П 354', amount: '3740400.02' });
    // ИИ прочитал другую сумму (не округление) или полный номер — его ответ не трогаем
    const other = { ...text, contractNumber: '354', amount: '3339642.87' };
    checkAgainstText(other, text);
    expect(other).toMatchObject({ contractNumber: '354', amount: '3339642.87' });
  });

  it('приложение «к Договору № 266 М4 от 10.07.2026»: номер целиком с суффиксом; «ПОСТАВЩИК» — роль, а не название', () => {
    const t = `ПРИЛОЖЕНИЕ № 1\nк Договору № 266 М4\nот 10.07.2026 года\nСПЕЦИФИКАЦИЯ\n№ Наименование товара Ед. изм Кол-во Цена Сумма\n1. Лист г/к 10мм т 5 9 000 000 45 000 000\nИТОГО: 45 000 000 сум\n` +
      `"ПОСТАВЩИК"\nOOO\n"ПОКУПАТЕЛЬ"\nСП ООО «NURA-HIGH-TECHNOLOGIES»\nПОСТАВЩИК:\nOOO "MEGA METALL TRADE"\nИНН 302093073\nПОКУПАТЕЛЬ:\nСП ООО «NURA-HIGH-TECHNOLOGIES» ИНН 308824313`;
    const d = parseContractText(t, '308824313');
    expect(d).toMatchObject({ contractNumber: '266 М4', contractDate: '2026-07-10', supplierName: 'OOO "MEGA METALL TRADE"', supplierInn: '302093073', amount: '45000000', currency: 'UZS' });
    expect(parseContractText('Договор № 266 М4 от 10.07.2026').contractNumber).toBe('266 М4');
    expect(parseContractText('Договор № 170 поставки товара от 01.02.2026').contractNumber).toBe('170');   // слово после номера — не часть номера
    expect(contractNoKeys('Договор № 266 М4 от 10.07.2026')).toContain(normContractNo('266М4'));
    expect(parseSupplier('"ПОСТАВЩИК" OOO и "ПОКУПАТЕЛЬ" MCHJ')).toBeNull();
  });
  it('узбекская спецификация: «Шартнома №№54», дата «шартнома тузиш сана», поставщик «Сотувчи», сумма «Жами»', () => {
    const t = `Спецификация №4 от 12.12.2026\nШартнома №№54\nstroy Gorod" Savdo Kompleksi 2-Blok 281-282-Savdo Do\`konlari 27.11.2026\n(шартнома тузиш жойи) (шартнома тузиш сана)\n31.12.2026\n(шартнома шу вақтгача амал қилади)\n` +
      `"ZOKIR-BUSINESS-BARAKA" MCHJ (кейинги ўринларда "Сотувчи" деб юритилади) ва "NURA-HIGH-TECHNOLOGIES" MCHJ QK (кейинги ўринларда "Харидор" деб юритилади)\n` +
      `№ Маҳсулот номи Ўлчов бирлиги Миқдори Нархи Суммаси\n1 Цемент М400 қоп 100 60 000 6 000 000\nЖами: 6 000 000 сўм\nСТИР: 309555111`;
    expect(parseContractText(t, '308824313')).toMatchObject({ contractNumber: '54', contractDate: '2026-11-27', supplierName: '"ZOKIR-BUSINESS-BARAKA" MCHJ', supplierInn: '309555111', amount: '6000000', currency: 'UZS', goods: 'Цемент М400' });
    // узбекский договор: «Бажарувчи»/«Буюртмачи», сумма «Шартноманинг умумий миқдори … сум 00 тийин (…), (17 000 000.00)», СТИР, товар из «Маҳсулот номи»
    const f = `ДОГОВОР ПОСТАВКИ НЕФТЕПРОДУКТОВ\nШартнома №230\nОбласть Ташкент\n(шартнома тузиш жойи)\n11.12.2026\n(шартнома тузиш сана)\n` +
      `"TEST NEFT" MCHJ(Савдо шохобча) (бундан буён - "Бажарувчи" деб аталади) номидан директор ALIEV A., бир томондан, ва ""NURA-HIGH-TECHNOLOGIES" MAS'ULIYATI CHEKLANGAN JAMIYAT QO\`SHMA KORXONA" (бундан буён – "Буюртмачи" деб аталади)\n` +
      `№ Маҳсулот номи\n(хизматлар)\nбирлиги Миқдори Нарх\n1 Дизтопливо\n(1000 литр)\n02710003001000000 - Дизел\nёқилғиси tonna 0.83000 18 287 435.46 15 178 571.43 12 % 1 821 428.57 17 000 000.00\n` +
      `Жами 15 178 571.43 1 821 428.57 17 000 000.00\nШартноманинг умумий миқдори Ўн етти миллион сум 00 тийин (сумма сўзлар билан), (17 000 000.00)\n` +
      `Бажарувчи\nСТИР: 301234567\nБуюртмачи\nСТИР: 308824313`;
    expect(parseContractText(f, '308824313')).toMatchObject({ contractNumber: '230', contractDate: '2026-12-11', supplierName: '"TEST NEFT" MCHJ', supplierInn: '301234567', amount: '17000000.00', currency: 'UZS', goods: 'Дизтопливо (1000 литр)' });
    // сумма прописью, тийины, «-00» вместо копеек, сумма в скобках после прописи
    expect(wordsToAmount('Сорок три миллиона восемь тысяч сум 00 тийин')).toBe('43008000');
    expect(wordsToAmount('Десять миллионов семьсот девяносто девять тысяч девятьсот девяносто девять сум 62 тийин')).toBe('10799999.62');
    expect(wordsToAmount("ikki yuz ellik million so'm")).toBe('250000000');
    expect(wordsToAmount('Ўн етти миллион сўм')).toBe('17000000');
    expect(findAmount('ИТОГО: 38 400 000,00 4 608 000-00 43 008 000-00\nОбщая сумма договора : Сорок три миллиона восемь тысяч сум 00 тийин в т.ч. НДС: 4 608 000-00')?.amount).toBe('43008000');
    expect(findAmount('Итого 9 642 856.80 1 157 142.82 10 799 999.62\nОбщая сумма договора составляет Десять миллионов семьсот девяносто девять тысяч девятьсот девяносто девять сум 62 тийин (сумма\nпрописью), (10 799 999.62)')?.amount).toBe('10799999.62');
    expect(findAmount('Общая сумма договора составляет: 1 290 240.00 (Один миллион двести девяносто тысяч двести сорок сум )')?.amount).toBe('1290240.00');
    expect(findAmount('ИТОГО: 43 008 000-00')?.amount).toBe('43008000.00');
    // товар: «1» отдельной строкой, «№ Наименование» без слова «товара»
    const g = parseContractText(`Договор №12/12\n12.12.2026\n"TEST SERVICES" MCHJ (именуемое в дальнейшем – Исполнитель)\n№ Наименование товаров\n(услуг)\nЕдиницы\n1\nЗамок\nраспределительного\nшкафа черный\n- штук 120.00000 80 357.14 9 642 856.80\nИтого 9 642 856.80 1 157 142.82 10 799 999.62`, '308824313');
    expect(g).toMatchObject({ contractNumber: '12/12', amount: '10799999.62', goods: 'Замок распределительного шкафа черный' });
    expect(parseContractText('Договор № 131 от 01.12.2026\nООО «TEST POWER»\n№ Наименование Ед.\nизм.\n1 Азот газообразный м3 64 20 160.00 1 290 240.00\nИТОГО: 1 290 240.00').goods).toBe('Азот газообразный');
    // записка: дата из номера и ИНН из названия — по одному разу
    expect(numberHasDate('871 от 12.12.2026')).toBe(true); expect(numberHasDate('834 от 24,11,2026')).toBe(true); expect(numberHasDate('230')).toBe(false);
    expect(splitSupplierInn('ООО «Alfa-Test» ИНН 206 569 319')).toEqual({ name: 'ООО «Alfa-Test»', inn: '206569319' });
    expect(splitSupplierInn('ООО «Alfa-Test»', '301000111')).toEqual({ name: 'ООО «Alfa-Test»', inn: '301000111' });
    // номер из названия файла, если в тексте его нет
    expect(parseFilename('Шартнома (СК)_ №54  27.11.2026 дан.pdf')).toEqual({ number: '54', date: '2026-11-27' });
    expect(parseFilename('Договор 1241Ш от 01.02.2026.docx')).toEqual({ number: '1241Ш', date: '2026-02-01' });
    expect(parseFilename('scan_0001.pdf')).toEqual({ number: null, date: null });
  });
  it('ИНН группами цифр («308 824 313») читается; ИНН нашей компании не принимается за поставщика', () => {
    const t = 'Покупатель: СП ООО «NURA-HIGH-TECHNOLOGIES» ИНН: 308 824 313\nПоставщик: ООО "ALFA STEEL" ИНН 305 111 222';
    expect(parseContractText(t, '308824313')).toMatchObject({ supplierInn: '305111222', supplierInns: ['305111222'] });
    expect(DEFAULT_TEMPLATE.ownInn).toBe('308824313');
  });
});

describe('узбекский счёт-договор Didox', () => {
  it('«"X" OK (… filiali) (бундан буён - "Бажарувчи" деб аталади)»: поставщик с формой OK, СТИР, сумма прописью и в скобках', () => {
    const t = 'Шартнома №77\nУста Ширин 1\n(шартнома тузиш жойи)\n26.11.2026\n(шартнома тузиш сана)\n' +
      '"TEST-ELECTRO" OK(Test filiali) (бундан буён - "Бажарувчи" деб аталади) номидан ҳаракат қилувчи директор TESTOV T., бир томондан, ва ""NURA-HIGH-TECHNOLOGIES" MAS\'ULIYATI CHEKLANGAN JAMIYAT QO`SHMA KORXONA" (бундан буён – "Буюртмачи" деб\nаталади) номидан\n' +
      '№ Маҳсулот номи\n(хизматлар)\n1\nФитинги для\nшлангов XPL\n10-01\n07307001006000000 - Муфта\nсоединительная шт. 20.00000 8 500.00 170 000.00 12 % 20 400.00 190 400.00\n' +
      'Жами 170 000.00 20 400.00 190 400.00\nШартноманинг умумий миқдори Бир юз тўқсон минг тўрт юз сум 00 тийин (сумма сўзлар билан), (190 400.00)\n' +
      '10. Томонларни юридик манзиллари ва реквизитлари\nБажарувчи\nНоми: "TEST-ELECTRO" OK (00002-Test\nfiliali)\nСТИР: 301234999\nБуюртмачи\nНоми: "NURA-HIGH-TECHNOLOGIES"\nСТИР: 308824313';
    expect(parseContractText(t, '308824313')).toMatchObject({ contractNumber: '77', contractDate: '2026-11-26', supplierName: '"TEST-ELECTRO" OK', supplierInn: '301234999', amount: '190400.00', currency: 'UZS', goods: 'Фитинги для шлангов XPL 10-01' });
  });

  it('поставщик — ИП без формы: данные из реквизитов в конце договора (ПИНФЛ 14 цифр, МФО, р/с, банк); банк покупателя — не поставщик', () => {
    const t = 'Договор\nДоговор №6\nТашкент\n11.12.2026\n(дата заключения договора)\n' +
      'TESTOV ALI VALIYEVICH (именуемое в дальнейшем – Исполнитель) в лице директора TESTOV ALI VALIYEVICH, с одной стороны, и\n' +
      '""NURA-HIGH-TECHNOLOGIES" MAS\'ULIYATI CHEKLANGAN JAMIYAT QO`SHMA KORXONA" (именуемое в дальнейшем – Заказчик) в лице директора TESTOV B.\n' +
      '1 Резинка - метр 1 590.00000 17 600.00 27 984 000.00 Без НДС 27 984 000.00\nИтого 27 984 000.00 27 984 000.00\n' +
      'Общая сумма договора составляет Двадцать семь миллионов девятьсот восемьдесят четыре тысячи сум 00 тийин (сумма прописью), (27 984\n000.00)\n' +
      '2.3. Форма платежа: 100% предоплата.\n3.1. Продукция отпускается "Поставщиком" в адрес "Покупателя".\n' +
      '7. Юридические адреса и реквизиты сторон\nИсполнитель\nНаименование: TESTOV ALI VALIYEVICH\nАдрес: Test tumani, TEST\nKO`CHASI, 3-UY\nТелефон: 998900000001\nФакс:\n' +
      'ИНН: 30000000000001\nОКЭД:\nР/С: 20218000000000000001\nБанк: ТОШКЕНТ Ш., "TEST BANK" АТБ\nТЕСТ ФИЛИАЛИ\nМФО: 01234\n' +
      'Заказчик\nНаименование: "NURA-HIGH-TECHNOLOGIES"\nMAS\'ULIYATI CHEKLANGAN JAMIYAT QO`SHMA\nKORXONA\nИНН: 308824313\nР/С: 20214000000000000002\nБанк: ТОШКЕНТ Ш., "TESTKAPITAL" АТ БАНКИНИНГ\nМФО: 05555';
    const d = parseContractText(t, '308824313');
    expect(d).toMatchObject({ contractNumber: '6', contractDate: '2026-12-11', supplierName: 'TESTOV ALI VALIYEVICH', supplierInn: '30000000000001', amount: '27984000', currency: 'UZS' });
    expect(d.requisites).toEqual({ name: 'TESTOV ALI VALIYEVICH', inn: '30000000000001', mfo: '01234', account: '20218000000000000001', bank: 'ТОШКЕНТ Ш., "TEST BANK" АТБ ТЕСТ ФИЛИАЛИ', address: 'Test tumani, TEST KO`CHASI, 3-UY', phone: '998900000001' });
    // Без блока реквизитов: ИП берётся из «… (именуемое в дальнейшем – Исполнитель)», а не банк из текста
    const noReq = t.slice(0, t.indexOf('7. Юридические'));
    expect(parseContractText(noReq + 'Банк: "TESTKAPITAL" АТ', '308824313').supplierName).toBe('TESTOV ALI VALIYEVICH');
  });
});

describe('спецификации к договору', () => {
  it('номер и дата спецификации — в реестре, в шапке файла, в протоколе Didox, в имени файла', () => {
    expect(specOf('Спецификация\n№10 от13.08.2026 по договору № 131\nот 09.06.2026')).toEqual({ no: '10', date: '2026-08-13' });
    expect(specOf('Спецификация  16 от 22.09.2026г\nДоговор №131 от 09.06.26')).toEqual({ no: '16', date: '2026-09-22' });
    expect(specOf('Cпецификация №25 от 16.11.2026 r')).toEqual({ no: '25', date: '2026-11-16' }); // C — латинская
    expect(specOf('Спецификация №21 от 26.10.26 к договору №131 от 09.06.26')).toEqual({ no: '21', date: '2026-10-26' });
    expect(specOf('Договор № 96 от 28.10.2026')).toBeNull();
    // Сокращение «СПЕЦ» / «Спец.» — тоже спецификация; «специальный», «спецодежда» — нет
    expect(specOf('Договору №266 М/4 от 10.07.2026 СПЕЦ №3 от 30.07.2026')).toEqual({ no: '3', date: '2026-07-30' });
    expect(specOf('Спец 21 от 11,08,2026 Договор №6 от 31.12.2026')).toEqual({ no: '21', date: '2026-08-11' });
    expect(specOf('Спец. №5 к договору №7')).toEqual({ no: '5', date: null });
    expect(specOf('Договор №7 на специальную технику 12')).toBeNull();
    expect(specOf('Спецодежда 2 шт')).toBeNull();
    expect(specOf('Дог №958 дан 07.09.2026 Спец №1 дан 07.09.2026')).toEqual({ no: '1', date: '2026-09-07' });
    expect(specOf('Спецификация №10 от 6 ноября 2026г. к договору купли-продажи №168')).toEqual({ no: '10', date: '2026-11-06' });
    expect(specOf('Спецификация №4 от 17 мая 2026г.')).toEqual({ no: '4', date: '2026-05-17' });
    expect(specOf('Спецификация № ЦАЦБ-003023 от 7 августа 2026 г. к Договору №1520')).toEqual({ no: 'цацб-003023', date: '2026-08-07' });
    expect(specOf('Приложение к договору №5')).toBeNull();
    expect(specOf('Спец-я №1 от 09.09.2025  к Контракту № TK-NURA2025 от 09.09.25')).toEqual({ no: '1', date: '2025-09-09' });
    expect(specOf('Договор №168 от 16.01.2026 Спец.№2 от 16.01.2026')).toEqual({ no: '2', date: '2026-01-16' });
    expect(specOf('договору № О-52 от 21.01.2026 СПЕЦ №6 27,07,2026')).toEqual({ no: '6', date: '2026-07-27' });
    expect(specOf('Спец №00КА-046933 от 16.11.2026   Договор № 01/2026-7687')).toEqual({ no: '00ка-046933', date: '2026-11-16' });
    expect(specOf('Спец-000001\\02\\2026 от 13.02.2026 к договору №Дог-000903\\02\\2026')).toEqual({ no: '1\\02\\2026', date: '2026-02-13' });
    expect(specOf('№Спец-000008\\08\\2026 от 25.08.2026 к договору')).toEqual({ no: '8\\08\\2026', date: '2026-08-25' });
    expect(specOf('Спец №Спец-000001\\01\\2026 к договору №Дог-00871\\01\\2026')).toEqual({ no: '1\\01\\2026', date: null });
    expect(specOf('Cпец № 3 от 23.07.2026 г.  к договору № L26-147')).toEqual({ no: '3', date: '2026-07-23' });
    expect(docSpec('СПЕЦ № 4 от 12.12.2026\nк Договору № 54 от 27.11.2026')).toEqual({ no: '4', date: '2026-12-12' });
    expect(docSpec('Приложение № 30\nк Договору № 131\nот 09.06.2026 г.\nСПЕЦИФИКАЦИЯ № 30\n1 Азот')).toEqual({ no: '30', date: null });
    expect(docSpec('Информация о документе\nНазвание документа Спецификация\nНомер и дата документа № 30 от 11.12.2026\nПо договору № 131 от 09.06.2026\nПриложение № 30')).toEqual({ no: '30', date: '2026-12-11' });
    // Упоминание спецификации в тексте договора — не спецификация
    expect(docSpec('ДОГОВОР ПОСТАВКИ № 5 от 01.12.2026\n1.1. Поставщик поставляет товар согласно Спецификации (Приложение №1).')).toBeNull();
    expect(parseFilename('Произвольный_документ_30_от_11_12_2026_.pdf')).toEqual({ number: '30', date: '2026-12-11' });
    expect(parseDayRu('25.12.2026')).toBe('2026-12-25');
    expect(parseDayRu('5.1', '2026-12-13')).toBe('2027-01-05');      // без года и уже прошла — следующий год
    expect(parseDayRu('31.02.2026')).toBeNull();
    expect(parseDayRu('1241Ш')).toBeNull();
    expect(specContractNo({ specNo: '30', specDate: '2026-12-11', contractNumber: '131', contractDate: '2026-06-09' })).toBe('Спецификация №30 от 11.12.2026 к договору №131 от 09.06.2026');
  });
});

// ───────── API и бот ─────────

let app: NestExpressApplication, prisma: PrismaClient;
const PW = 'StrongPassw0rd!x';
type S = { agent: ReturnType<typeof request.agent>; csrf: string };
async function login(email: string, password: string): Promise<S & { status: number; body: any }> {
  const agent = request.agent(app.getHttpServer());
  const r = await agent.post('/api/auth/login').send({ email, password });
  return { agent, csrf: r.body?.user?.csrfToken, status: r.status, body: r.body };
}
const post = (s: S, u: string) => s.agent.post(u).set('x-csrf-token', s.csrf);
const put = (s: S, u: string) => s.agent.put(u).set('x-csrf-token', s.csrf);
const get = (s: S, u: string) => s.agent.get(u);
const s_patch = (s: S, u: string) => s.agent.patch(u).set('x-csrf-token', s.csrf);
const s_del = (s: S, u: string) => s.agent.delete(u).set('x-csrf-token', s.csrf);
async function user(admin: S, email: string, who: { role?: string }, name?: string) {
  const c = await post(admin, '/api/users').send({ email, name: name ?? email.split('@')[0], ...who, password: PW });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const a = await login(email, PW); await post(a, '/api/auth/change-password').send({ current: PW, next: PW + '2' });
  return { ...(await login(email, PW + '2')), id: c.body.id as string };
}
const uniq = () => randomUUID().slice(0, 8);
let admin: S, mgr: S & { id: string }, viewer: S & { id: string };
let PFX = '';   // своя серия номеров записок у mgr

// Имитация Telegram Bot API: записывает вызовы, отдаёт файл договора
let tg: Server; const calls: { method: string; body: any }[] = []; let docx: Buffer; const saved: Record<string, string | undefined> = {};
const updates: any[] = [];
let dropSends = 0;   // столько ближайших sendMessage оборвать (сбой сети)
let aiReply: unknown = null;   // ответ подставного Claude (POST /v1/messages) — JSON по схеме
let tgPort = 0;

beforeAll(async () => {
  const zip = new JSZip();
  zip.file('word/document.xml', `<w:document><w:body><w:p><w:r><w:t>ДОГОВОР ПОСТАВКИ № TB-${'77'}</w:t></w:r></w:p><w:p><w:r><w:t>от 01.12.2026 ООО "BOT SUPPLIER" ИНН 399000111</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>Общая сумма договора составляет 100 000 000 сум.</w:t></w:r></w:p><w:p><w:r><w:t>Порядок оплаты: 30% предоплата, оставшиеся 70% оплаты после поставки.</w:t></w:r></w:p></w:body></w:document>`);
  docx = await zip.generateAsync({ type: 'nodebuffer' });
  tg = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      if (url.startsWith('/file/')) { res.end(docx); return; }
      if (url.startsWith('/v1/messages')) {
        calls.push({ method: 'claude', body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: JSON.stringify(aiReply) }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
        return;
      }
      const method = url.split('/').pop()!;
      if (method === 'sendMessage' && dropSends > 0) { dropSends--; req.socket.destroy(); return; }
      const raw = Buffer.concat(chunks);
      let body: any = {};
      if ((req.headers['content-type'] ?? '').includes('json')) body = JSON.parse(raw.toString() || '{}');
      else body = { multipart: true, size: raw.length, hasPdf: raw.includes(Buffer.from('%PDF')) };
      calls.push({ method, body });
      res.setHeader('content-type', 'application/json');
      const result = method === 'getFile' ? { file_path: 'documents/file_1.docx' } : method === 'getMe' ? { username: 'test_doc_bot' } : method === 'getUpdates' ? updates.splice(0) : true;
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise<void>((r) => tg.listen(0, '127.0.0.1', r));
  const port = (tg.address() as any).port; tgPort = port;
  for (const [k, v] of Object.entries({ DOC_BOT_TOKEN: 'DOCTOKEN', DOC_BOT_API_BASE: `http://127.0.0.1:${port}`, APP_BASE_URL: 'https://pf.example.test', ANTHROPIC_API_KEY: '' })) { saved[k] = process.env[k]; if (v) process.env[k] = v; else delete process.env[k]; }
  const { createApp } = await import('../src/app.factory');
  app = await createApp({ logger: false }); await app.init(); prisma = new PrismaClient();
  const r = await login('root@example.test', 'InitialPassw0rd!');
  if (r.status === 200) await post(r, '/api/auth/change-password').send({ current: 'InitialPassw0rd!', next: PW });
  admin = await login('root@example.test', PW);
  expect(admin.status).toBe(200);
  mgr = await user(admin, `memo-mgr-${uniq()}@example.test`, { role: 'MANAGER' }, 'Адилов Юсуф');
  viewer = await user(admin, `memo-view-${uniq()}@example.test`, { role: 'VIEWER' });
  PFX = `T${uniq().slice(0, 5).toUpperCase()}-`;
  const pr = await put(mgr, '/api/memos/profile').send({ name: 'Адилов Юсуф', phone: '90 123 45 67', start: `${PFX}3080` });
  expect(pr.status, JSON.stringify(pr.body)).toBe(200);
});
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise((r) => tg.close(r)); await prisma.$disconnect(); await app.close();
});

/** Договор заводит менеджер (owner): менеджер видит только свои договоры, записки и бот — по ним. */
async function contract(number: string, amount: string, openingPaid: string, taxId?: string, owner: S = mgr) {
  const sup = await post(admin, '/api/suppliers').send({ name: `ООО "MEMO ${uniq()}"`, ...(taxId ? { taxId } : {}) });
  expect(sup.status, JSON.stringify(sup.body)).toBe(201);
  const c = await post(owner, '/api/contracts').send({ supplierId: sup.body.id, number, contractDate: '2026-11-19', project: '10260274', amount, currency: 'UZS', openingPaid });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  return c.body.id as string;
}

describe('служебные записки: данные сотрудника и своя нумерация', () => {
  it('без ФИО, телефона и номера записку не создать; данные проверяются; у каждого своя серия; дата — по Ташкенту', async () => {
    const clerk = await user(admin, `memo-clerk-${uniq()}@example.test`, { role: 'MANAGER' }, 'Холматов Мурод');
    const id = await contract(`PR-${uniq()}`, '1000000', '0', undefined, clerk);
    const no = await post(clerk, '/api/memos').send({ contractId: id, option: 'rest' });
    expect(no.status).toBe(400);
    expect(no.body.code).toBe('MEMO_PROFILE_REQUIRED');
    expect((await get(clerk, '/api/memos/profile')).body).toMatchObject({ complete: false, suggestName: 'Холматов Мурод', nextNumber: null });
    expect((await put(clerk, '/api/memos/profile').send({ phone: '12' })).status).toBe(400);
    expect((await put(clerk, '/api/memos/profile').send({ start: 'CO-' })).status).toBe(400);
    const taken = await put(clerk, '/api/memos/profile').send({ start: `${PFX}9000` });   // префикс mgr
    expect(taken.status).toBe(400);
    expect(taken.body.message).toMatch(/уже у сотрудника/);
    const mine = `X${uniq().slice(0, 4).toUpperCase()}-`;
    const ok = await put(clerk, '/api/memos/profile').send({ name: '  Холматов   Мурод ', phone: '+998 (91) 222-33-44', start: `${mine.toLowerCase()}17` });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ name: 'Холматов Мурод', phone: '+998 91 222 33 44', nextNumber: `${mine}17`, complete: true });
    const m1 = (await post(clerk, '/api/memos').send({ contractId: id, custom: '10%' })).body;
    const m2 = (await post(clerk, '/api/memos').send({ contractId: id, custom: '10%' })).body;
    expect([m1.number, m2.number]).toEqual([`${mine}17`, `${mine}18`]);
    expect((await get(clerk, '/api/memos/profile')).body.nextNumber).toBe(`${mine}19`);
    const memo = await prisma.paymentMemo.findUniqueOrThrow({ where: { id: m1.id } });
    expect(memo.responsible).toBe('Холматов Мурод\n+998 91 222 33 44');
    const tashkent = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date());
    expect(memo.memoDate.toISOString().slice(0, 10)).toBe(tashkent);
    // Чужой занятый номер не выдаётся
    expect((await put(admin, '/api/memos/profile').send({ name: 'Админ', phone: '901112233', start: `${mine}18` })).status).toBe(400);
  });
});

describe('служебные записки: API', () => {
  it('расчёт, создание с заявкой, защита от превышения остатка, отмена, PDF и публичная ссылка', async () => {
    const id = await contract(`1241Ш-${uniq()}`, '249210000', '57370100');
    expect((await get(viewer, `/api/memos/suggest?contractId=${id}`)).status).toBe(403);
    const s = (await get(mgr, `/api/memos/suggest?contractId=${id}`)).body;
    expect(s).toMatchObject({ remaining: '191839900.00', paidCount: 1, pending: '0.00' });
    expect(s.options[0]).toMatchObject({ key: 'rest', percent: '76.98', recommended: true });

    expect((await post(viewer, '/api/memos').send({ contractId: id, option: 'rest' })).status).toBe(403);
    expect((await post(mgr, '/api/memos').send({ contractId: id, custom: '300000000' })).status).toBe(400); // больше остатка
    expect((await post(mgr, '/api/memos').send({ contractId: id })).status).toBe(400);
    const m = await post(mgr, '/api/memos').send({ contractId: id, option: 'rest' });
    expect(m.status, JSON.stringify(m.body)).toBe(201);
    expect(m.body.number).toBe(`${PFX}3080`);

    const memo = await prisma.paymentMemo.findUniqueOrThrow({ where: { id: m.body.id } });
    expect(memo).toMatchObject({ note: '76.98 % оплата (Финальная)', responsible: 'Адилов Юсуф\n+998 90 123 45 67', orderNo: '10260274', stage: 'FINAL', source: 'WEB' });
    const req = await prisma.paymentRequest.findUniqueOrThrow({ where: { id: memo.requestId! } });
    expect(req.amount.toFixed(2)).toBe('191839900.00');
    expect(req.status).toBe('REQUESTED');

    // Остаток уже запрошен — вторая записка невозможна
    const s2 = (await get(mgr, `/api/memos/suggest?contractId=${id}`)).body;
    expect(s2).toMatchObject({ remaining: '0.00', pending: '191839900.00', options: [] });
    expect((await post(mgr, '/api/memos').send({ contractId: id, option: 'rest' })).status).toBe(400);

    // Печать: из приложения и по публичной ссылке без входа
    const pdf = await get(mgr, `/api/memos/${m.body.id}/pdf`).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (c: Buffer) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    expect(m.body.viewUrl).toBe(`https://pf.example.test/api/memos/p/${memo.viewToken}`);
    const pub = await request(app.getHttpServer()).get(`/api/memos/p/${memo.viewToken}`);
    expect(pub.status).toBe(200);
    expect(pub.headers['x-robots-tag']).toMatch(/noindex/);
    expect((await request(app.getHttpServer()).get(`/api/memos/p/${'x'.repeat(32)}`)).status).toBe(404);
    expect((await request(app.getHttpServer()).get(`/api/memos/${m.body.id}/pdf`)).status).toBe(401);

    // Отмена: заявка тоже отменяется, остаток снова доступен
    expect((await post(mgr, `/api/memos/${m.body.id}/cancel`)).status).toBe(204);
    expect((await prisma.paymentRequest.findUniqueOrThrow({ where: { id: memo.requestId! } })).status).toBe('CANCELLED');
    expect((await get(mgr, `/api/memos/suggest?contractId=${id}`)).body.remaining).toBe('191839900.00');
    expect((await post(mgr, `/api/memos/${m.body.id}/cancel`)).status).toBe(400);
    const list = (await get(viewer, `/api/memos?contractId=${id}`)).body.items;
    expect(list).toEqual([expect.objectContaining({ number: m.body.number, status: 'CANCELLED', requestStatus: 'CANCELLED' })]);
    expect(await prisma.auditLog.count({ where: { entityId: m.body.id, action: { in: ['memo.create', 'memo.cancel'] } } })).toBe(2);
  });

  it('свой процент; номера идут подряд; шаблон меняет только администратор', async () => {
    const id = await contract(`P-${uniq()}`, '1000000', '0');
    const a = (await post(mgr, '/api/memos').send({ contractId: id, custom: '25%' })).body;
    const b = (await post(mgr, '/api/memos').send({ contractId: id, custom: '100000' })).body;
    expect(Number(b.number.slice(PFX.length))).toBe(Number(a.number.slice(PFX.length)) + 1);
    const ma = await prisma.paymentMemo.findUniqueOrThrow({ where: { id: a.id } });
    expect(ma).toMatchObject({ note: '25 % оплата (Аванс)' });
    expect(ma.amount.toFixed(2)).toBe('250000.00');

    const t = (await get(mgr, '/api/memos/template')).body;
    expect(t).toMatchObject({ prefix: 'CO-', copiesPerPage: 3 });
    expect((await put(mgr, '/api/memos/template').send(t)).status).toBe(403);
    expect((await put(admin, '/api/memos/template').send({ ...t, copiesPerPage: 5 })).status).toBe(400);
    expect((await put(admin, '/api/memos/template').send({ ...t, signers: [...t.signers, { title: 'Главный бухгалтер', name: 'Иванова А.' }] })).status).toBe(200);
    expect((await get(mgr, '/api/memos/template')).body.signers).toHaveLength(4);
    expect((await put(admin, '/api/memos/template').send(t)).status).toBe(200);
  });
});

describe('договоры: форма как в таблице, фильтр «оплачено/долг», план по неделям, просмотр PDF', () => {
  it('создание по названию контрагента и номеру с датой; «Оплачено» меняется с причиной; сетка плана; счётчики; PDF открывается в браузере', async () => {
    const tag = uniq();
    // Новый контрагент по названию; тот же контрагент по названию без кавычек — не дублируется
    const c1 = await post(admin, '/api/contracts').send({ supplierName: `"VODIY ${tag}" MCHJ`, number: `Договор №16-${tag} от 04.08.2026`, goods: 'Счетчик', amount: '1358432000', openingPaid: '703764800', currency: 'UZS', project: 'P1' });
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    const c2 = await post(admin, '/api/contracts').send({ supplierName: `VODIY ${tag} MCHJ`, number: `№17-${tag}`, amount: '100', currency: 'UZS' });
    expect(c2.status).toBe(201);
    const a = (await get(admin, `/api/contracts/${c1.body.id}`)).body, b = (await get(admin, `/api/contracts/${c2.body.id}`)).body;
    expect(a).toMatchObject({ contractDate: '2026-08-04', openingPaid: '703764800.00', debt: '654667200.00', supplier: { name: `"VODIY ${tag}" MCHJ` } });
    expect(b.supplier.id).toBe(a.supplier.id);
    expect((await post(admin, '/api/contracts').send({ number: 'x', amount: '1', currency: 'UZS' })).status).toBe(400);

    // «Оплачено» правится только с причиной
    expect((await s_patch(admin, `/api/contracts/${a.id}`).send({ openingPaid: '1000000000' })).status).toBe(400);
    expect((await s_patch(admin, `/api/contracts/${a.id}`).send({ openingPaid: '2000000000', reason: 'ошибка' })).status).toBe(400);   // больше суммы
    expect((await s_patch(admin, `/api/contracts/${a.id}`).send({ openingPaid: '1000000000', reason: 'акт сверки' })).status).toBe(200);
    expect((await get(admin, `/api/contracts/${a.id}`)).body.debt).toBe('358432000.00');
    expect(await prisma.auditLog.count({ where: { entityId: a.id, action: 'contract.update_financial' } })).toBe(1);

    // План по неделям одной формой: создать, изменить, удалить
    const put1 = await put(admin, `/api/calendar/contract/${a.id}/plans`).send({ year: 2026, cells: [{ month: 8, week: 1, amount: '203764800' }, { month: 10, week: 1, amount: '654667200' }, { month: 11, week: 1, amount: '500000000' }] });
    expect(put1.status, JSON.stringify(put1.body)).toBe(200);
    expect(put1.body.changed).toBe(3);
    const put2 = await put(admin, `/api/calendar/contract/${a.id}/plans`).send({ year: 2026, cells: [{ month: 8, week: 1, amount: '203764800' }, { month: 10, week: 1, amount: '1' }, { month: 11, week: 1, amount: null }] });
    expect(put2.body.changed).toBe(2);
    expect((await prisma.planEntry.findMany({ where: { contractId: a.id }, orderBy: { month: 'asc' } })).map((p) => [p.month, p.amount.toFixed(0)])).toEqual([[8, '203764800'], [10, '1']]);
    expect((await put(viewer, `/api/calendar/contract/${a.id}/plans`).send({ year: 2026, cells: [] })).status).toBe(403);
    // Сетка с месяца договора переходит на следующий год: год — у каждой ячейки
    const put3 = await put(admin, `/api/calendar/contract/${a.id}/plans`).send({ cells: [{ year: 2026, month: 12, week: 4, amount: '5' }, { year: 2027, month: 1, week: 1, amount: '6' }] });
    expect(put3.status, JSON.stringify(put3.body)).toBe(200);
    expect((await prisma.planEntry.findMany({ where: { contractId: a.id, OR: [{ year: 2027 }, { month: 12 }] }, orderBy: { year: 'asc' } })).map((p) => [p.year, p.month, p.week])).toEqual([[2026, 12, 4], [2027, 1, 1]]);
    expect((await put(admin, `/api/calendar/contract/${a.id}/plans`).send({ cells: [{ month: 1, week: 1, amount: '1' }] })).status).toBe(400);   // без года — нельзя
    await put(admin, `/api/calendar/contract/${a.id}/plans`).send({ cells: [{ year: 2026, month: 12, week: 4, amount: null }, { year: 2027, month: 1, week: 1, amount: null }] });

    // Список: счётчики «все / без долга / с долгом», число плановых платежей, долг в USD для сортировки
    const paidOff = await post(admin, '/api/contracts').send({ supplierName: `VODIY ${tag}`, number: `№18-${tag}`, amount: '50', openingPaid: '50', currency: 'UZS' });
    const l = (await get(admin, `/api/contracts?q=${tag}`)).body;
    expect(l.counts).toEqual({ all: 3, paid: 1, open: 2 });
    expect(l.items.find((x: any) => x.id === a.id)).toMatchObject({ planCount: 2 });
    expect((await get(admin, `/api/contracts?q=${tag}&state=CLOSED`)).body.items.map((x: any) => x.id)).toEqual([paidOff.body.id]);
    expect((await get(admin, `/api/contracts?q=${tag}&sort=debtUsd&dir=desc`)).status).toBe(200);
    expect((await get(admin, '/api/dashboard')).body.kpi).toEqual(expect.objectContaining({ paidFull: expect.any(Number), withDebt: expect.any(Number) }));

    // Документ: PDF открывается в браузере (?view=1), Word — только скачивание
    const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
    const up = await post(admin, `/api/contracts/${a.id}/documents`).attach('file', pdfBuf, 'договор.pdf');
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const v = await get(admin, `/api/contracts/${a.id}/documents/${up.body.id}?view=1`);
    expect(v.headers['content-disposition']).toMatch(/^inline;/);
    expect(v.headers['content-type']).toBe('application/pdf');
    expect((await get(admin, `/api/contracts/${a.id}/documents/${up.body.id}`)).headers['content-disposition']).toMatch(/^attachment;/);
    const w = await post(admin, `/api/contracts/${a.id}/documents`).attach('file', await contractDocx('X'), 'x.docx');
    expect((await get(admin, `/api/contracts/${a.id}/documents/${w.body.id}?view=1`)).headers['content-disposition']).toMatch(/^attachment;/);
  });
});

describe('служебные записки: несколько договоров в одной записке', () => {
  it('добавить договор другого поставщика: своя заявка, печать с «Итого» и суммой прописью, отмена — все заявки; ограничения', async () => {
    const a = await contract(`ML-${uniq()}`, '3000000', '0');
    const b = await contract(`ML-${uniq()}`, '2000000', '0');
    const m = (await post(mgr, '/api/memos').send({ contractId: a, custom: '1000000' })).body;
    const add = await post(mgr, '/api/memos').send({ contractId: b, option: 'rest', appendTo: m.id });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect(add.body).toMatchObject({ id: m.id, number: m.number, addedLine: 2 });
    expect((await get(mgr, '/api/memos/profile')).body.nextNumber).toBe(`${PFX}${Number(m.number.slice(PFX.length)) + 1}`);   // номер не тратится
    expect((await post(mgr, '/api/memos').send({ contractId: b, custom: '1', appendTo: m.id })).status).toBe(400);          // тот же договор
    expect((await post(admin, '/api/memos').send({ contractId: a, custom: '1', appendTo: m.id })).status).toBe(403);       // чужая записка

    const list = (await get(viewer, `/api/memos?contractId=${b}`)).body.items;
    expect(list).toEqual([expect.objectContaining({ id: m.id, mine: false, lines: [expect.objectContaining({ position: 2, contract: expect.objectContaining({ id: b }), amount: '2000000.00', requestStatus: 'REQUESTED' })] })]);
    expect((await get(mgr, `/api/memos/suggest?contractId=${b}`)).body).toMatchObject({ remaining: '0.00', pending: '2000000.00' });

    const pdf = await get(mgr, `/api/memos/${m.id}/pdf`).buffer(true).parse((res, cb) => { const x: Buffer[] = []; res.on('data', (c: Buffer) => x.push(c)); res.on('end', () => cb(null, Buffer.concat(x))); });
    const { extractText, getDocumentProxy } = await import('unpdf');
    const text = (await extractText(await getDocumentProxy(new Uint8Array(pdf.body as Buffer)), { mergePages: true })).text.replace(/\s+/g, ' ');
    expect(text).toMatch(/Итого: 3 000 000 сум/);
    expect(text).toMatch(/Сумма прописью: Три миллиона сум 00 тийин/);
    expect(text).toContain('2 000 000');

    expect((await post(mgr, `/api/memos/${m.id}/cancel`)).status).toBe(204);
    const reqs = await prisma.paymentRequest.findMany({ where: { contractId: { in: [a, b] } } });
    expect(reqs.map((r) => r.status)).toEqual(['CANCELLED', 'CANCELLED']);
    expect((await post(mgr, '/api/memos').send({ contractId: a, custom: '1', appendTo: m.id })).status).toBe(400);           // отменена
    expect(await prisma.auditLog.count({ where: { entityId: m.id, action: 'memo.add_line' } })).toBe(1);
  });
});

describe('документы договоров в Google Drive, строка в Google Таблице', () => {
  let srv: Server, base = '';
  const files: { name: string; parents: string[]; mime: string; size: number }[] = [];
  const folders: { name: string; parents?: string[] }[] = [];
  let sheetName = 'Реестр договоров';
  const env: Record<string, string | undefined> = {};
  beforeAll(async () => {
    srv = createServer((req, res) => {
      const u = new URL(req.url!, 'http://x'); const ch: Buffer[] = [];
      req.on('data', (c) => ch.push(c));
      req.on('end', () => {
        const body = Buffer.concat(ch);
        const json = (code: number, o: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (u.pathname === '/token') return json(200, { access_token: 'AT' });
        if (u.pathname.endsWith('/htmlview')) { res.writeHead(200, { 'content-type': 'text/html' }); return void res.end(`items.push({name: "Другой", pageUrl: "x", gid: "1"});items.push({name: "${sheetName}", pageUrl: "https:\\/\\/x", gid: "1647756487"});`); }
        if (req.headers.authorization !== 'Bearer AT') return json(401, {});
        if (u.pathname === '/drive/v3/files' && req.method === 'POST') { const m = JSON.parse(body.toString()); folders.push(m); return json(200, { id: `FOLDER${folders.length}` }); }
        if (u.pathname === '/upload/drive/v3/files' && u.searchParams.get('uploadType') === 'multipart') {
          const boundary = /boundary=(\S+)/.exec(req.headers['content-type'] ?? '')![1]!;
          const parts = body.toString('latin1').split(`--${boundary}`);
          const meta = JSON.parse(Buffer.from(parts[1]!.split('\r\n\r\n')[1]!, 'latin1').toString('utf8'));
          const data = parts[2]!.slice(parts[2]!.indexOf('\r\n\r\n') + 4, -2);
          files.push({ ...meta, size: Buffer.byteLength(data, 'latin1') });
          return json(200, { id: `FILE${files.length}`, size: String(Buffer.byteLength(data, 'latin1')) });
        }
        if (/^\/drive\/v3\/files\/FOLDER\d+$/.test(u.pathname)) return json(200, { id: 'x', trashed: false });
        json(404, {});
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(srv.address() as any).port}`;
    for (const [k, v] of Object.entries({ GOOGLE_DRIVE_BASE: base, GOOGLE_DOCS_BASE: base, GOOGLE_TOKEN_URL: `${base}/token`, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs', GOOGLE_REDIRECT_URI: 'http://localhost/cb', TOKEN_ENCRYPTION_KEY: 'unit-test-encryption-key-0123456789abcdef' })) { env[k] = process.env[k]; process.env[k] = v; }
  });
  afterAll(async () => {
    await prisma.googleCredential.deleteMany({ where: { email: 'docs-owner@gmail.test' } });
    await prisma.appSetting.deleteMany({ where: { key: 'driveDocs' } });
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise((r) => srv.close(r));
  });

  it('файл договора уходит копией в папку «Procurement Finance — договоры / Поставщик»; на странице договора — ссылки на Drive и на строку таблицы', async () => {
    const num = `GD-${uniq()}`;
    const id = await contract(num, '1000000', '0');
    // Google не подключён — файл только на сервере
    const up0 = await post(admin, `/api/contracts/${id}/documents`).attach('file', await contractDocx(num), 'до подключения.docx');
    expect(up0.status, JSON.stringify(up0.body)).toBe(201);
    const c0 = (await get(admin, `/api/contracts/${id}`)).body;
    expect(c0).toMatchObject({ driveConnected: false, documents: [expect.objectContaining({ driveUrl: null })] });

    const rootUser = await prisma.user.findFirstOrThrow({ where: { email: 'root@example.test' } });
    await prisma.googleCredential.create({ data: { userId: rootUser.id, email: 'docs-owner@gmail.test', refreshTokenEnc: encryptSecret('RT'), scope: 'openid email https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file', canWrite: true } });
    const r = await post(mgr, '/api/memos/read-file').field('contractId', id).attach('file', await contractDocx(num, '399000333'), 'Договор GD.docx');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    for (let i = 0; i < 50 && !(await prisma.contractDocument.findUniqueOrThrow({ where: { id: r.body.documentId } })).driveFileId; i++) await new Promise((x) => setTimeout(x, 100));
    const doc = await prisma.contractDocument.findUniqueOrThrow({ where: { id: r.body.documentId } });
    expect(doc.driveFileId).toMatch(/^FILE\d+$/);
    const f = files.find((x) => x.name === `№${num} — Договор GD.docx`)!;
    expect(f).toMatchObject({ size: doc.size, mimeType: doc.mime });
    expect(folders.map((x) => x.name)).toEqual(expect.arrayContaining(['Procurement Finance — договоры', expect.stringMatching(/^ООО "MEMO /)]));

    // Документ, прикреплённый до подключения, отправляет проход воркера
    const { DriveDocsService } = await import('../src/system/drive-docs.service');
    const sw = await app.get(DriveDocsService).sweep(50);
    expect(sw.fail).toBe(0);
    expect((await prisma.contractDocument.findUniqueOrThrow({ where: { id: up0.body.id } })).driveFileId).toBeTruthy();
    expect(await app.get(DriveDocsService).upload(up0.body.id)).toBe('skip');   // второй раз не отправляется

    // Строка в Google Таблице: gid листа узнаётся из таблицы по ссылке и запоминается
    let src = await prisma.googleSource.findFirst({ orderBy: { createdAt: 'asc' } });
    if (!src) src = await prisma.googleSource.create({ data: { name: 'T', url: 'https://docs.google.com/spreadsheets/d/TESTSHEETID0123456789', spreadsheetId: 'TESTSHEETID0123456789', mode: 'PUBLIC', sheetName, planYear: 2026, createdById: rootUser.id } });
    sheetName = src.sheetName;
    await prisma.googleSource.update({ where: { id: src.id }, data: { sheetGid: null } });
    const batch = await prisma.importBatch.create({ data: { status: 'COMMITTED', committedAt: new Date(), sheetName, filename: 'gs', fileSha256: uniq(), filePath: '', createdById: rootUser.id, sourceId: src.id } });
    await prisma.contract.update({ where: { id }, data: { sourceRow: 714, sourceBatchId: batch.id } });
    const c1 = (await get(admin, `/api/contracts/${id}`)).body;
    expect(c1.driveConnected).toBe(true);
    expect(c1.documents.every((d: any) => /^https:\/\/drive\.google\.com\/file\/d\/FILE\d+\/view$/.test(d.driveUrl))).toBe(true);
    expect(c1.sheet).toEqual({ row: 714, sheet: sheetName, url: `https://docs.google.com/spreadsheets/d/${src.spreadsheetId}/edit#gid=1647756487&range=714:714` });
    expect((await prisma.googleSource.findUniqueOrThrow({ where: { id: src.id } })).sheetGid).toBe('1647756487');
  });

  it('несколько таблиц: ссылка ведёт в ту таблицу, из которой договор; на странице Google — папки Drive; «Включить запись» одной кнопкой', async () => {
    const rootUser = await prisma.user.findFirstOrThrow({ where: { email: 'root@example.test' } });
    const cred = await prisma.googleCredential.findUniqueOrThrow({ where: { userId: rootUser.id } });
    const sid = `SECOND${uniq()}SHEET0123456789`;
    const second = await prisma.googleSource.create({ data: { name: 'Вторая', url: `https://docs.google.com/spreadsheets/d/${sid}`, spreadsheetId: sid, mode: 'OAUTH', credentialId: cred.id, sheetName: 'Склад', sheetGid: '42', planYear: 2026, createdById: rootUser.id } });
    try {
      const batch = await prisma.importBatch.create({ data: { status: 'COMMITTED', committedAt: new Date(), sheetName: 'Склад', filename: 'gs2', fileSha256: uniq(), filePath: '', createdById: rootUser.id, sourceId: second.id } });
      const id = await contract(`T2-${uniq()}`, '500', '0');
      await prisma.contract.update({ where: { id }, data: { sourceRow: 9, sourceBatchId: batch.id } });
      expect((await get(admin, `/api/contracts/${id}`)).body.sheet).toEqual({ row: 9, sheet: 'Склад', url: `https://docs.google.com/spreadsheets/d/${sid}/edit#gid=42&range=9:9` });

      // Статус для администратора: где лежат копии договоров, резервные копии; менеджеру — без папок
      const st = (await get(admin, '/api/google/status')).body;
      expect(st.drive).toMatchObject({ available: true, email: 'docs-owner@gmail.test', docs: { folderUrl: expect.stringMatching(/^https:\/\/drive\.google\.com\/drive\/folders\/FOLDER\d+$/) }, backup: { enabled: false } });
      expect(st.drive.docs.sent).toBeGreaterThanOrEqual(2);
      expect((await get(mgr, '/api/google/status')).status).toBe(403);   // менеджер видит только свои договоры — раздела Google (таблица со всеми договорами) у него нет

      // Включить запись в таблицу одной кнопкой (аккаунт с правом записи уже подключён у этого администратора)
      expect((await post(mgr, `/api/google/sources/${second.id}/enable-write`)).status).toBe(403);
      const ew = await post(admin, `/api/google/sources/${second.id}/enable-write`);
      expect(ew.status, JSON.stringify(ew.body)).toBe(200);
      expect(ew.body).toMatchObject({ liveSync: true, writeBack: true, autoSync: true, mode: 'OAUTH' });
    } finally {
      await prisma.googleSource.delete({ where: { id: second.id } });
    }
  });
});

describe('бот документов', () => {
  const chat = 555000 + Math.floor(Math.random() * 1000);
  const msg = (extra: object) => ({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, chat: { id: chat, type: 'private' }, from: { id: chat, username: 'tester' }, ...extra } });
  const texts = () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text as string);

  it('привязка по коду, договор из файла (Word) -> график 30/70 -> записка на 30 %: PDF и ссылка', async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    const bot = app.get(DocBotService);
    const number = `TB-77`;
    await prisma.contract.updateMany({ where: { number }, data: { number: `old-${uniq()}` } }); // повторный запуск на той же БД
    const id = await contract(number, '100000000', '0', '399000111');

    // Без привязки бот ничего не делает, только объясняет
    calls.length = 0;
    await bot.handle(msg({ text: 'TB-77' }));
    expect(texts().at(-1)).toMatch(/не подключён/);

    const link = await post(mgr, '/api/memos/telegram/link');
    expect(link.status).toBe(201);
    expect(link.body.deepLink).toBe(`https://t.me/test_doc_bot?start=${link.body.code}`);
    await bot.handle(msg({ text: '/start WRONGCODE' }));
    expect(texts().at(-1)).toMatch(/недействителен/);
    await bot.handle(msg({ text: `/start ${link.body.code}` }));
    expect(texts().at(-1)).toMatch(/вы вошли как Адилов Юсуф/);
    expect((await get(mgr, '/api/memos/telegram')).body).toMatchObject({ botConfigured: true, aiConfigured: false, links: [{ id: String(chat), username: 'tester' }] });

    // Группы игнорируются
    calls.length = 0;
    await bot.handle({ update_id: 1, message: { message_id: 2, chat: { id: -100, type: 'group' }, from: { id: chat }, text: 'TB-77' } } as any);
    expect(calls).toHaveLength(0);

    // Файл договора
    await bot.handle(msg({ document: { file_id: 'F1', file_name: 'Договор TB-77.docx', file_size: docx.length } }));
    const card = calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(card.body.text).toMatch(/Остаток к оплате: 100 000 000 UZS/);
    expect(card.body.text).toMatch(/График: 30 % предоплата → 70 % после поставки/);
    const kb = card.body.reply_markup.inline_keyboard.flat();
    expect(kb[0]).toMatchObject({ text: '✅ 30 % — 30 000 000 UZS', callback_data: 'opt:term' });
    expect((await prisma.contract.findUniqueOrThrow({ where: { id } })).paymentTerms).toEqual([{ percent: 30, label: 'предоплата' }, { percent: 70, label: 'после поставки' }]);
    expect(await prisma.contractDocument.count({ where: { contractId: id } })).toBe(1);

    // Кнопка «по графику» -> записка
    calls.length = 0;
    await bot.handle({ update_id: 2, callback_query: { id: 'q1', from: { id: chat }, data: 'opt:term', message: { message_id: 3, chat: { id: chat, type: 'private' } } } });
    const memo = await prisma.paymentMemo.findFirstOrThrow({ where: { contractId: id }, orderBy: { seq: 'desc' } });
    expect(memo).toMatchObject({ source: 'BOT', note: '30 % оплата (Аванс)', stage: 'ADVANCE' });
    expect(memo.amount.toFixed(2)).toBe('30000000.00');
    expect(calls.find((c) => c.method === 'sendDocument')?.body).toMatchObject({ multipart: true, hasPdf: true });
    expect(texts().at(-1)).toContain(`https://pf.example.test/api/memos/p/${memo.viewToken}`);
    // Старая кнопка больше не действует
    await bot.handle({ update_id: 3, callback_query: { id: 'q2', from: { id: chat }, data: 'opt:term', message: { message_id: 3, chat: { id: chat, type: 'private' } } } });
    expect(texts().at(-1)).toMatch(/уже не действует/);
    expect(await prisma.paymentMemo.count({ where: { contractId: id } })).toBe(1);

    // Номер текстом -> свой процент; ошибка ввода оставляет в режиме ввода
    await bot.handle(msg({ text: 'tb 77' }));
    expect(texts().at(-1)).toMatch(/Уже в заявках \(не оплачено\): 30 000 000/);
    await bot.handle({ update_id: 4, callback_query: { id: 'q3', from: { id: chat }, data: 'custom', message: { message_id: 4, chat: { id: chat, type: 'private' } } } });
    await bot.handle(msg({ text: '95%' }));
    expect(texts().at(-1)).toMatch(/больше остатка/);
    await bot.handle(msg({ text: '10%' }));
    expect(await prisma.paymentMemo.count({ where: { contractId: id, status: 'ACTIVE' } })).toBe(2);

    // Опрос: смещение сохраняется
    updates.push(msg({ text: '/help' }));
    expect(await bot.pollOnce(0)).toBe(1);
    expect(((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'docBotOffset' } })).value as any).offset).toBeGreaterThan(0);
  });

  it('разовый обрыв связи с Telegram не превращается во «Внутреннюю ошибку»: сообщение отправляется повторно', async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    const bot = app.get(DocBotService);
    calls.length = 0; dropSends = 1;
    await bot.handle(msg({ text: '/help' }));
    expect(dropSends).toBe(0);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).not.toMatch(/Внутренняя ошибка/);
  });

  it('новый сотрудник: перед первой запиской бот один раз спрашивает ФИО, телефон и номер, потом делает записку', async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    const bot = app.get(DocBotService);
    const nm = await user(admin, `memo-bot2-${uniq()}@example.test`, { role: 'MANAGER' }, 'Жалолов Бахтиёр');
    const chat2 = chat + 7000;
    const m2 = (extra: object) => ({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, chat: { id: chat2, type: 'private' }, from: { id: chat2 }, ...extra } });
    const say = (c: any) => c.method === 'sendMessage' && c.body.chat_id === chat2;
    const last = () => calls.filter(say).at(-1)!.body.text as string;
    await bot.handle(m2({ text: `/start ${(await post(nm, '/api/memos/telegram/link')).body.code}` }));
    const num = `NB-${uniq()}`;
    const id = await contract(num, '2000000', '0', undefined, nm);
    await bot.handle(m2({ text: num }));
    expect(last()).toMatch(/Сколько оплачиваем/);
    calls.length = 0;
    await bot.handle({ update_id: 9, callback_query: { id: 'q9', from: { id: chat2 }, data: 'opt:rest', message: { message_id: 3, chat: { id: chat2, type: 'private' } } } });
    expect(calls.filter(say).map((c) => c.body.text).join('\n')).toMatch(/Перед первой запиской[\s\S]*ФИО \(например: Жалолов Бахтиёр\)/);
    expect(await prisma.paymentMemo.count({ where: { contractId: id } })).toBe(0);
    await bot.handle(m2({ text: 'Жалолов Бахтиёр' }));
    expect(last()).toMatch(/рабочий телефон/);
    await bot.handle(m2({ text: 'нет' }));
    expect(last()).toMatch(/⚠ Напишите рабочий телефон/);
    await bot.handle(m2({ text: '93 555 66 77' }));
    expect(last()).toMatch(/С какого номера продолжить/);
    const pfx = `B${uniq().slice(0, 4).toUpperCase()}-`;
    calls.length = 0;
    await bot.handle(m2({ text: `${pfx}501` }));
    const memo = await prisma.paymentMemo.findFirstOrThrow({ where: { contractId: id } });
    expect(memo).toMatchObject({ number: `${pfx}501`, responsible: 'Жалолов Бахтиёр\n+998 93 555 66 77', source: 'BOT' });
    expect(calls.some((c) => c.method === 'sendDocument')).toBe(true);
    expect(last()).toMatch(new RegExp(`Служебная записка ${pfx}501 от \\d\\d\\.\\d\\d\\.\\d{4} готова`));
    // Второй раз не спрашивает; /me показывает данные
    await bot.handle(m2({ text: '/me' }));
    expect(last()).toMatch(new RegExp(`Жалолов Бахтиёр, \\+998 93 555 66 77, следующая записка ${pfx}502`));
  });

  it('подробный ответ после записки и «➕ Добавить ещё договор»: второй договор другого поставщика — строкой в ту же записку', async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    const bot = app.get(DocBotService);
    const a = `MA-${uniq()}`, b = `MB-${uniq()}`;
    const ida = await contract(a, '7269800', '0', '305417250');
    const idb = await contract(b, '1000000', '0');
    const btn = (data: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), callback_query: { id: 'q', from: { id: chat }, data, message: { message_id: 9, chat: { id: chat, type: 'private' } } } });
    const lastMsg = () => calls.filter((c) => c.method === 'sendMessage').at(-1)!.body;
    await bot.handle(msg({ text: a }));
    await btn('opt:rest');
    const memo = await prisma.paymentMemo.findFirstOrThrow({ where: { contractId: ida } });
    const r1 = lastMsg();
    expect(r1.text).toMatch(new RegExp(`✅ Служебная записка ${memo.number} от .* готова`));
    expect(r1.text).toMatch(/Поставщик: ООО "MEMO .*", ИНН\/СТИР 305417250/);
    expect(r1.text).toMatch(/К оплате: 7 269 800 UZS — 100 % оплата/);
    expect(r1.text).toMatch(/Останется после оплаты: 0 UZS/);
    expect(r1.text).toMatch(/Прописью: Семь миллионов двести шестьдесят девять тысяч восемьсот сум 00 тийин/);
    expect(r1.text).toContain(`🔗 Договор в приложении: https://pf.example.test/contracts/${ida}`);
    expect(r1.text).toMatch(/Google Таблиц/);
    expect(r1.reply_markup.inline_keyboard[0][0]).toEqual({ text: `➕ Добавить ещё договор в ${memo.number}`, callback_data: `add:${memo.id}` });

    await btn(`add:${memo.id}`);
    expect(lastMsg().text).toMatch(new RegExp(`добавлен в записку ${memo.number}`));
    await bot.handle(msg({ text: b }));
    expect(lastMsg().text).toMatch(new RegExp(`➕ Добавляется в записку ${memo.number}`));
    calls.length = 0;
    await btn('opt:rest');
    const lines = await prisma.paymentMemoLine.findMany({ where: { memoId: memo.id } });
    expect(lines).toEqual([expect.objectContaining({ position: 2, contractId: idb, note: '100 % оплата (Полная)' })]);
    expect(await prisma.paymentMemo.count({ where: { contractId: idb } })).toBe(0);
    expect((await prisma.paymentRequest.findUniqueOrThrow({ where: { id: lines[0]!.requestId! } })).comment).toBe(`Служебная записка ${memo.number} (строка 2): 100 % оплата (Полная)`);
    const r2 = lastMsg().text as string;
    expect(r2).toMatch(new RegExp(`➕ В записку ${memo.number} добавлен договор \\(строка 2\\)`));
    expect(r2).toMatch(/1\) 📄 Договор №MA-[\s\S]*2\) 📄 Договор №MB-/);
    expect(r2).toMatch(/Итого: 8 269 800 UZS\nПрописью: Восемь миллионов двести шестьдесят девять тысяч восемьсот сум 00 тийин/);
    expect(calls.find((c) => c.method === 'sendDocument')?.body).toMatchObject({ hasPdf: true });
    // /cancel сбрасывает режим добавления: следующий договор — новая записка
    await btn(`add:${memo.id}`);
    await bot.handle(msg({ text: '/cancel' }));
    expect((await prisma.botChat.findUniqueOrThrow({ where: { chatId: BigInt(chat) } })).state).toEqual({ step: 'idle' });
  });

  it('неизвестный договор: предложение создать из файла (только с правом на договоры)', async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    const bot = app.get(DocBotService);
    await prisma.contract.updateMany({ where: { number: 'TB-77' }, data: { number: `old-${uniq()}` } });
    calls.length = 0;
    await bot.handle(msg({ document: { file_id: 'F2', file_name: 'c.docx', file_size: docx.length } }));
    const last = calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(last.body.text).toMatch(/ещё нет в реестре — похоже, это новый договор[\s\S]*Создать его по данным файла/);
    expect(last.body.reply_markup.inline_keyboard[0][0].callback_data).toBe('newc');
    await bot.handle({ update_id: 5, callback_query: { id: 'q4', from: { id: chat }, data: 'newc', message: { message_id: 5, chat: { id: chat, type: 'private' } } } });
    // Сначала — «№ Заказа/Проект», одним вопросом с примером
    expect(texts().at(-1)).toMatch(/Какой «№ Заказа\/Проект» указать для договора №TB-77\? Напишите номер заказа или проект \(например: Завод учун/);
    await bot.handle(msg({ text: 'Завод учун' }));
    // Затем — «Исполнитель» (колонка в Google Таблице): кнопки с именами из реестра или своё имя сообщением
    expect(texts().at(-1)).toMatch(/Кто «Исполнитель» \(ответственный\) по договору №TB-77\? Выберите или напишите имя/);
    await bot.handle(msg({ text: 'Юсуф' }));
    // Этот же файл уже прикреплён к прежнему TB-77 (переименован выше) — бот предупреждает о повторной загрузке
    expect(texts().at(-1)).toMatch(/⚠ Этот же файл уже загружен — договор №old-.*Создать ещё один договор\?/);
    expect(calls.filter((c) => c.method === 'sendMessage').at(-1)!.body.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data)).toEqual(['dup:use', 'dup:new', 'cancel']);
    await bot.handle({ update_id: 6, callback_query: { id: 'q5', from: { id: chat }, data: 'dup:new', message: { message_id: 5, chat: { id: chat, type: 'private' } } } });
    const c = await prisma.contract.findFirstOrThrow({ where: { number: { startsWith: 'Договор №TB-77' }, status: 'ACTIVE' }, include: { supplier: true } });
    expect(c.project).toBe('Завод учун');
    expect(c.executor).toBe('Юсуф');
    expect(texts().join('\n')).toMatch(/создан в реестре, заказ\/проект: Завод учун, исполнитель: Юсуф \(запомнил — дальше спрашивать не буду; сменить — \/exec\)/);
    expect(c.supplier).toMatchObject({ taxId: '399000111' });
    expect(c.amount.toFixed(2)).toBe('100000000.00');
    expect(texts().at(-1)).toMatch(/Сколько оплачиваем/);
    // Записка → «Когда должна пройти оплата?»: неделя уходит в план (календарь и колонка недели в таблице)
    await bot.handle({ update_id: 6, callback_query: { id: 'q5', from: { id: chat }, data: 'opt:term', message: { message_id: 6, chat: { id: chat, type: 'private' } } } });
    const rep = calls.filter((x) => x.method === 'sendMessage').at(-1)!.body;
    expect(rep.text).toMatch(/📅 Когда должна пройти оплата 30 000 000 UZS\?/);
    const kb = rep.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(kb).toEqual(expect.arrayContaining(['plan:0', 'plan:1', 'plan:2', 'plan:date', 'plan:no']));
    await bot.handle(msg({ text: '25.12.2026' }));
    expect(texts().at(-1)).toMatch(/📅 Оплата запланирована: W4 декабря \(\d\d\.12–31\.12\) — 30 000 000 UZS/);
    const plan = await prisma.planEntry.findFirstOrThrow({ where: { contractId: c.id, year: 2026, month: 12, week: 4 } });
    expect(plan.amount.toFixed(2)).toBe('30000000.00');
    expect(plan.note).toMatch(/Служебная записка /);
    // Запомнен: в следующий раз бот не спрашивает. Сменить — /exec (кнопкой или своим именем)
    expect((await app.get(MemosServiceRef()).executorChoices(mgr.id)).remembered).toBe('Юсуф');
    await bot.handle(msg({ text: '/exec' }));
    const ex = calls.filter((x) => x.method === 'sendMessage').at(-1)!.body;
    expect(ex.text).toMatch(/Кого ставить «Исполнителем» в новые договоры\? Выберите или напишите имя\. Сейчас: Юсуф\./);
    expect(ex.reply_markup.inline_keyboard[0][0]).toEqual({ text: '✅ Юсуф', callback_data: 'exs:0' });
    await bot.handle(msg({ text: 'Тест Тестович' }));
    expect(texts().at(-1)).toBe('Запомнил: «Исполнитель» в новых договорах — Тест Тестович.');
    await bot.handle(msg({ text: '/exec' }));
    await bot.handle({ update_id: 7, callback_query: { id: 'q7', from: { id: chat }, data: 'exs:0', message: { message_id: 7, chat: { id: chat, type: 'private' } } } });
    expect(texts().at(-1)).toBe('Запомнил: «Исполнитель» в новых договорах — Тест Тестович.');
    await app.get(MemosServiceRef()).rememberExecutor(mgr.id, 'Юсуф');
  });
  const asDocx = async (...lines: string[]) => {
    const zip = new JSZip();
    zip.file('word/document.xml', `<w:document><w:body>${lines.map((l) => `<w:p><w:r><w:t>${l}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`);
    return zip.generateAsync({ type: 'nodebuffer' });
  };
  const sendFile = async (buf: Buffer, name: string) => {
    const keep = docx; docx = buf;
    try { await (await bot()).handle(msg({ document: { file_id: `F-${uniq()}`, file_name: name, file_size: buf.length } })); } finally { docx = keep; }
  };
  const bot = async () => app.get((await import('../src/memos/doc-bot.service')).DocBotService);
  const press = async (data: string) => (await bot()).handle({ update_id: Math.floor(Math.random() * 1e9), callback_query: { id: 'q', from: { id: chat }, data, message: { message_id: 9, chat: { id: chat, type: 'private' } } } });
  const lastBody = () => calls.filter((c) => c.method === 'sendMessage').at(-1)!.body;

  it('доп. соглашение к спецификации: бот показывает «было → станет» и меняет сумму сразу; уменьшение ниже оплаченного — предупреждение; новый договор из соглашения не создаётся', async () => {
    const tag = uniq().toUpperCase(), no = `AM-${tag}`, inn = `38${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
    const sup = await post(admin, '/api/suppliers').send({ name: `ООО "AMEND ${tag}"`, taxId: inn });
    const specNo = `Спецификация №7 от 01.12.2026 к договору №${no} от 09.06.2026`;
    const id = (await post(mgr, '/api/contracts').send({ supplierId: sup.body.id, number: specNo, amount: '1000000', currency: 'UZS', openingPaid: '400000' })).body.id as string;
    const amend = (...body: string[]) => asDocx('ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 1 от 15.12.2026', `к Спецификации № 7 к Договору № ${no} от 09.06.2026`, `Поставщик "AMEND ${tag}" MCHJ ИНН ${inn}`, ...body);
    calls.length = 0;
    await sendFile(await amend('1. Общая сумма спецификации составляет: 1 500 000.00 сум с НДС'), 'доп1.docx');
    expect(texts().join('\n')).toMatch(/📑 Доп\. соглашение №1 от 15\.12\.2026/);
    expect(lastBody().text).toMatch(/Сумма: 1 000 000 → 1 500 000 UZS \(\+500 000\)/);
    expect(lastBody().reply_markup.inline_keyboard[0][0]).toEqual({ text: '✅ Изменить сумму на 1 500 000', callback_data: 'amd:yes' });
    await press('amd:yes');
    expect(texts().at(-1)).toMatch(/✅ Сумма .* изменена: 1 000 000 → 1 500 000 UZS/);
    const c = await prisma.contract.findUniqueOrThrow({ where: { id } });
    expect(c.amount.toFixed(2)).toBe('1500000.00');
    expect(c.notes).toMatch(/Доп\. согл\. №1 от 15\.12\.2026: сумма 1 000 000 → 1 500 000 UZS/);
    const a1 = await prisma.contractAmendment.findFirstOrThrow({ where: { contractId: id } });
    expect(a1).toMatchObject({ number: '1' });
    expect(a1.date?.toISOString().slice(0, 10)).toBe('2026-12-15');
    expect(a1.documentId).toBeTruthy();
    expect(await prisma.contractDocument.count({ where: { contractId: id, deletedAt: null } })).toBe(1);

    // второе соглашение: «уменьшить сумму на 1 200 000» → 300 000 < оплачено 400 000 — предупреждение; сумму исправляют вручную
    await sendFile(await asDocx('ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 2 от 20.12.2026', `к Спецификации № 7 к Договору № ${no} от 09.06.2026`, `Поставщик "AMEND ${tag}" MCHJ ИНН ${inn}`, '1. Уменьшить общую сумму спецификации на 1 200 000.00 сум.'), 'доп2.docx');
    expect(lastBody().text).toMatch(/Сумма: 1 500 000 → 300 000 UZS \(−1 200 000\)/);
    expect(lastBody().text).toMatch(/будет переплата 100 000 UZS/);
    await press('amd:edit');
    await (await bot()).handle(msg({ text: '450 000' }));
    expect(lastBody().text).toMatch(/Сумма: 1 500 000 → 450 000 UZS/);
    expect(lastBody().text).not.toMatch(/переплата/);
    await press('amd:yes');
    expect((await prisma.contract.findUniqueOrThrow({ where: { id } })).amount.toFixed(2)).toBe('450000.00');
    const list = (await get(mgr, `/api/contracts/${id}/amendments`)).body.items;
    expect(list.map((x: any) => [x.number, x.amountBefore, x.amountAfter])).toEqual([['1', '1000000.00', '1500000.00'], ['2', '1500000.00', '450000.00']]);

    // соглашение к договору, которого нет в реестре — предложения создать договор нет
    await sendFile(await asDocx('ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 3', `к Договору № NOPE-${tag} от 01.01.2026`, `Поставщик "AMEND ${tag}" MCHJ ИНН ${inn}`, 'Общая сумма договора составляет 5 000 000 сум.'), 'доп3.docx');
    expect(lastBody().text).toMatch(/это доп\. соглашение №3 к договору .* но такого договора в реестре не нашлось/i);
    expect(JSON.stringify(lastBody().reply_markup ?? {})).not.toContain('newc');
  });

  it('спецификация: существующая находится сразу; новой (№30 при №10–11) — предложение создать её; ИНН поставщика запоминается', async () => {
    const tag = uniq().toUpperCase(), no = `S131-${tag}`, inn = `39${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
    const sup = await post(admin, '/api/suppliers').send({ name: `ООО "SPEC ${tag}"` });
    const mk = async (n: string, amount: string) => (await post(mgr, '/api/contracts').send({ supplierId: sup.body.id, number: n, amount, currency: 'UZS', openingPaid: '0' })).body.id as string;
    const s10 = await mk(`Спецификация\n№10 от13.08.2026 по договору № ${no}\nот 09.06.2026`, '1290240');
    await mk(`Спецификация  11 от 20.08.2026г\nДоговор №${no} от 09.06.26`, '6370560');
    const spec = (n: string, date: string) => asDocx(`Приложение № ${n}`, `к Договору № ${no}`, 'от 09.06.2026 г.', `СПЕЦИФИКАЦИЯ № ${n}${date}`,
      `Поставщик "SPEC ${tag}" MCHJ ИНН ${inn}`, '1 Азот газообразный м3 64 20 160.00 1 290 240.00', 'ИТОГО: 1 290 240.00',
      '1. Общая сумма договора составляет: 1 290 240.00 (Один миллион двести девяносто тысяч двести сорок сум ) с НДС 12 %');
    // №10 есть в реестре — сразу карточка, без списка из всех спецификаций
    calls.length = 0;
    await sendFile(await spec('10', ''), 'spec10.docx');
    expect(lastBody().text).toMatch(/Сколько оплачиваем/);
    expect(lastBody().text).toContain(`📄 Спецификация №10 от13.08.2026 по договору № ${no} от 09.06.2026\n`);
    expect(lastBody().text).toMatch(new RegExp(`🧠 Запомнил: ИНН ${inn} — поставщику ООО "SPEC ${tag}"`));
    expect((await prisma.supplier.findUniqueOrThrow({ where: { id: sup.body.id } })).taxId).toBe(inn);
    expect(await prisma.contractDocument.count({ where: { contractId: s10 } })).toBe(1);
    // №30 — новой спецификации нет: предложение создать (дата из имени файла)
    await sendFile(await spec('30', ''), 'Произвольный_документ_30_от_11_12_2026_.docx');
    expect(texts().join('\n')).toMatch(/Спецификация №30 от 11\.12\.2026/);
    expect(lastBody().text).toMatch(new RegExp(`Спецификации №30 от 11\\.12\\.2026 к договору №${no} от 09\\.06\\.2026 ещё нет в реестре \\(есть спецификации №10, №11\\) — похоже, это новая спецификация`));
    expect(lastBody().reply_markup.inline_keyboard[0][0]).toEqual({ text: '➕ Создать спецификацию из файла', callback_data: 'newc' });
    await press('newc');
    expect(texts().at(-1)).toMatch(new RegExp(`Какой «№ Заказа/Проект» указать для спецификации №30 к договору №${no}\\?`));
    await press('nproj');
    // «Исполнителя» больше не спрашивает: запомнен с прошлого раза
    expect(texts().join('\n')).toMatch(/создан в реестре, исполнитель: Юсуф \(как в прошлый раз; сменить — \/exec\)/);
    expect(texts().join('\n')).not.toMatch(/по спецификации №30\? Выберите или напишите имя/);
    const c = await prisma.contract.findFirstOrThrow({ where: { number: `Спецификация №30 от 11.12.2026 к договору №${no} от 09.06.2026` } });
    expect(c.supplierId).toBe(sup.body.id);
    expect(c.executor).toBe('Юсуф');
    expect(c.contractDate?.toISOString().slice(0, 10)).toBe('2026-12-11');
    expect(c.amount.toFixed(2)).toBe('1290240.00');
    expect(texts().at(-1)).toMatch(/Сколько оплачиваем/);
    // Тот же файл ещё раз — спецификация уже есть
    await sendFile(await spec('30', ''), 'Произвольный_документ_30_от_11_12_2026_.docx');
    expect(lastBody().text).toMatch(/Сколько оплачиваем/);
    expect(await prisma.contract.count({ where: { number: { contains: no }, status: 'ACTIVE' } })).toBe(3);
  });

  it('тот же номер только у другого поставщика — это новый договор: только «Создать», чужие не предлагаются; номер вручную — выбор, он запоминается', async () => {
    const tag = uniq().toUpperCase(), no = `96${tag}`;
    const other = await contract(`Договор № ${no} от 28.10.2026`, '9200000', '0');
    const file = await asDocx(`Договор-счет №${no}`, 'г. Ташкент 11 декабря 2026 г.', `"INTRAST ${tag}" MCHJ (именуемое в дальнейшем – ПОСТАВЩИК), и "NURA-HIGH-TECHNOLOGIES" MCHJ (ПОКУПАТЕЛЬ)`,
      'Итого: 6 300 000 сум', 'Общая сумма договора составляет 6 300 000 сум.');
    calls.length = 0;
    await sendFile(file, 'Произвольный_документ.docx');
    const b = lastBody();
    expect(b.text).toMatch(new RegExp(`Договора №${no} от 11\\.12\\.2026 с "INTRAST ${tag}" MCHJ в реестре нет — это новый договор \\(номер «${no}» в реестре есть только у других поставщиков\\)`));
    expect(b.reply_markup.inline_keyboard.flat()).toEqual([{ text: '➕ Создать договор из файла', callback_data: 'newc' }, { text: '✖ Отмена', callback_data: 'cancel' }]);
    // Пользователь сам пишет номер — значит, ищет именно его: показываем список, выбор запоминается
    await (await bot()).handle(msg({ text: no }));
    expect(lastBody().text).toMatch(/есть только у другого поставщика/);
    await press('pick:0');
    expect(lastBody().text).toMatch(new RegExp(`🧠 Запомнил: «"INTRAST ${tag}" MCHJ» — это ООО "MEMO`));
    await sendFile(file, 'Произвольный_документ.docx');
    expect(lastBody().text).toMatch(/🧠 Узнал договор по прошлому выбору\.[\s\S]*Сколько оплачиваем/);
    expect(await prisma.contractDocument.count({ where: { contractId: other } })).toBe(1); // тот же файл не дублируется
  });

  it('поиск «как угодно»: кириллица/латиница, по звучанию, другая раскладка — в боте и на сайте; текст без цифр после файла — поиск, а не номер', async () => {
    const { swapLayout } = await import('@pf/shared');
    const lt = uniq().replace(/\d/g, (d) => 'kmnprstvxz'[Number(d)]!);   // только буквы — чтобы раскладка/транслит работали и для метки
    const sup = await post(admin, '/api/suppliers').send({ name: `"FARHOD STEEL ${lt}" MCHJ` });
    expect(sup.status).toBe(201);
    const c = await post(mgr, '/api/contracts').send({ supplierId: sup.body.id, number: `FS-${lt}`, contractDate: '2026-11-19', project: '10260274', amount: '5000', currency: 'UZS', openingPaid: '0' });
    expect(c.status).toBe(201);
    const queries = [`Фарход стил ${lt}`, `Farhod Steel ${lt}`, `farhodsteel ${lt}`, swapLayout(`farhod steel ${lt}`)];
    for (const q of queries) {
      expect((await get(admin, `/api/contracts?q=${encodeURIComponent(q)}`)).body.items.map((x: any) => x.id), q).toEqual([c.body.id]);
      expect((await get(admin, `/api/suppliers?q=${encodeURIComponent(q)}`)).body.items.map((x: any) => x.id), q).toEqual([sup.body.id]);
      expect((await get(admin, `/api/payments?q=${encodeURIComponent(q)}`)).status, q).toBe(200);
    }
    expect((await get(admin, `/api/contracts?q=${encodeURIComponent(`Фарход стил ${lt} арматура`)}`)).body.items).toEqual([]);   // каждое слово должно найтись
    const year = 2026, cal = await get(admin, `/api/calendar/month?year=${year}&month=12&q=${encodeURIComponent(`Фарход ${lt}`)}`);
    expect(cal.status).toBe(200);

    // Бот: /find по-русски и в другой раскладке
    const b = await bot();
    for (const q of [`Фарход стил ${lt}`, swapLayout(`farhod steel ${lt}`)]) {
      await b.handle(msg({ text: `/find ${q}` }));
      expect(texts().at(-1), q).toMatch(new RegExp(`найдено 1[\\s\\S]*№FS-${lt}`, 'i'));
    }
    // После файла без поставщика текст без цифр — это поиск, а не «номер договора» (раньше: «Создать из файла нельзя…»)
    await b.handle(msg({ text: '/cancel' }));
    await prisma.botChat.update({ where: { chatId: BigInt(chat) }, data: { state: { step: 'notfound', extracted: { contractNumber: '214', supplierName: null, amount: '100', currency: 'UZS' } } } });
    await b.handle(msg({ text: `Farhod ${lt}` }));
    expect(texts().at(-1)).toMatch(new RegExp(`🔎 «Farhod ${lt}»: найдено 1`));
    expect(texts().at(-1)).not.toMatch(/Создать из файла нельзя/);
  });

  it('мини-приложение Telegram: вход по подписи initData (без пароля), сводка, поиск, папки Drive, «Исполнитель»; /app — кнопка приложения', async () => {
    const { verifyInitData } = await import('../src/memos/tg-app.controller');
    const { createHmac } = await import('node:crypto');
    const sign = (fields: Record<string, string>, token = 'DOCTOKEN') => {
      const check = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
      const hash = createHmac('sha256', createHmac('sha256', 'WebAppData').update(token).digest()).update(check).digest('hex');
      return new URLSearchParams({ ...fields, hash }).toString();
    };
    const now = String(Math.floor(Date.now() / 1000));
    const good = sign({ auth_date: now, query_id: 'AAE', user: JSON.stringify({ id: chat, first_name: 'T', username: 'tester' }) });
    expect(verifyInitData(good, 'DOCTOKEN')).toEqual({ id: String(chat), username: 'tester' });
    expect(verifyInitData(good, 'OTHER')).toBeNull();                                                          // чужой бот
    expect(verifyInitData(good.replace('tester', 'hacker'), 'DOCTOKEN')).toBeNull();                          // подменили данные
    expect(verifyInitData(sign({ auth_date: String(Math.floor(Date.now() / 1000) - 3 * 86400), user: JSON.stringify({ id: chat }) }), 'DOCTOKEN')).toBeNull();   // старая подпись

    const anon = () => request(app.getHttpServer());
    expect((await anon().post('/api/tg/auth').send({ initData: good.replace('tester', 'hacker') })).status).toBe(401);
    const stranger = await anon().post('/api/tg/auth').send({ initData: sign({ auth_date: now, user: JSON.stringify({ id: 999000111 }) }) });
    expect(stranger.status).toBe(403);
    expect(stranger.body.code).toBe('NOT_LINKED');
    const a = await anon().post('/api/tg/auth').send({ initData: good });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.user).toMatchObject({ name: 'Адилов Юсуф' });
    const tok = a.body.token as string, csrf = a.body.user.csrfToken as string;
    const g = (u: string) => anon().get(u).set('authorization', `Bearer ${tok}`);
    expect((await anon().get('/api/tg/home')).status).toBe(401);
    expect((await anon().get('/api/tg/home').set('authorization', 'Bearer xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).status).toBe(401);

    const home = await g('/api/tg/home');
    expect(home.status, JSON.stringify(home.body)).toBe(200);
    expect(home.body).toMatchObject({ name: 'Адилов Юсуф', appUrl: 'https://pf.example.test/dashboard' });
    expect(home.body.debt.totals.length).toBeGreaterThan(0);

    // Поиск «как угодно» и папка поставщика в Google Drive
    const lt = uniq().replace(/\d/g, (d) => 'kmnprstvxz'[Number(d)]!);
    const sup = await post(admin, '/api/suppliers').send({ name: `"MINIAPP STEEL ${lt}" MCHJ` });
    const c = await post(mgr, '/api/contracts').send({ supplierId: sup.body.id, number: `MA-${lt}`, project: '1', amount: '1000', currency: 'UZS', openingPaid: '0' });
    expect(c.status).toBe(201);
    const s = await g(`/api/tg/search?q=${encodeURIComponent(`Миниапп стил ${lt}`)}`);
    expect(s.body.items.map((x: any) => x.id)).toEqual([c.body.id]);
    const prev = await prisma.appSetting.findUnique({ where: { key: 'driveDocs' } });
    await prisma.appSetting.upsert({ where: { key: 'driveDocs' }, create: { key: 'driveDocs', value: { rootId: 'ROOT1', folders: { [sup.body.id]: 'FOLDER1' } } }, update: { value: { ...((prev?.value as object) ?? {}), folders: { ...(((prev?.value as any)?.folders) ?? {}), [sup.body.id]: 'FOLDER1' } } } });
    try {
      const f = await g(`/api/tg/folders?q=${encodeURIComponent(`miniapp ${lt}`)}`);
      expect(f.body.items).toEqual([expect.objectContaining({ id: sup.body.id, url: 'https://drive.google.com/drive/folders/FOLDER1', contracts: 1 })]);
      expect((await g(`/api/tg/folder?supplierId=${sup.body.id}`)).body.url).toBe('https://drive.google.com/drive/folders/FOLDER1');
    } finally {
      if (prev) await prisma.appSetting.update({ where: { key: 'driveDocs' }, data: { value: prev.value as object } }); else await prisma.appSetting.delete({ where: { key: 'driveDocs' } });
    }
    // Расчёт записки и договор — обычными API сайта по той же сессии
    expect((await g(`/api/memos/suggest?contractId=${c.body.id}`)).body.remaining).toBe('1000.00');
    expect((await g(`/api/contracts/${c.body.id}`)).status).toBe(200);
    // «Исполнитель»: изменение — с CSRF-токеном
    expect((await anon().put('/api/tg/executor').set('authorization', `Bearer ${tok}`).send({ name: 'Тест' })).status).toBe(403);
    expect((await anon().put('/api/tg/executor').set('authorization', `Bearer ${tok}`).set('x-csrf-token', csrf).send({ name: 'Юсуф' })).body).toEqual({ current: 'Юсуф' });
    expect((await g('/api/tg/executor')).body.current).toBe('Юсуф');
    expect((await g('/api/tg/plan-weeks')).body.weeks).toHaveLength(3);
    expect((await g('/api/tg/week')).status).toBe(200);
    expect((await g('/api/tg/debt')).status).toBe(200);
    expect((await g('/api/tg/memos')).status).toBe(200);

    // Бот: /app — кнопка мини-приложения
    calls.length = 0;
    await (await bot()).handle(msg({ text: '/app' }));
    expect(lastBody().reply_markup.inline_keyboard[0][0]).toEqual({ text: '📱 Открыть приложение', web_app: { url: 'https://pf.example.test/tg' } });
  });

  it('мини-приложение по ролям: «Ждут вас» и разделы управления — только по правам роли, сервер закрывает чужое', async () => {
    const { createHmac } = await import('node:crypto');
    const enter = async (userId: string, tgId: number) => {
      await prisma.telegramLink.upsert({ where: { telegramUserId: BigInt(tgId) }, create: { telegramUserId: BigInt(tgId), chatId: BigInt(tgId), userId }, update: { userId } });
      const f: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: tgId }) };
      const check = Object.keys(f).sort().map((k) => `${k}=${f[k]}`).join('\n');
      const hash = createHmac('sha256', createHmac('sha256', 'WebAppData').update('DOCTOKEN').digest()).update(check).digest('hex');
      const r = await request(app.getHttpServer()).post('/api/tg/auth').send({ initData: new URLSearchParams({ ...f, hash }).toString() });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const tok = r.body.token as string, csrf = r.body.user.csrfToken as string;
      return {
        get: (u: string) => request(app.getHttpServer()).get(u).set('authorization', `Bearer ${tok}`),
        post: (u: string) => request(app.getHttpServer()).post(u).set('authorization', `Bearer ${tok}`).set('x-csrf-token', csrf),
      };
    };
    const base = 880000 + Math.floor(Math.random() * 1000) * 10;
    const fin = await user(admin, `memo-fin-${uniq()}@example.test`, { role: 'FINANCE' });
    const root = await prisma.user.findUniqueOrThrow({ where: { email: 'root@example.test' } });
    const V = await enter(viewer.id, base + 1), F = await enter(fin.id, base + 2), M = await enter(mgr.id, base + 3), A = await enter(root.id, base + 4);

    // Заявка менеджера ждёт финансиста
    const cid = await contract(`ROLE-${uniq()}`, '5000', '0');
    const rq = await M.post('/api/payment-requests').send({ contractId: cid, amount: '100', dueDate: new Date(Date.now() + 86400_000).toISOString().slice(0, 10) });
    expect(rq.status, JSON.stringify(rq.body)).toBe(201);

    const hv = (await V.get('/api/tg/home')).body, hf = (await F.get('/api/tg/home')).body, hm = (await M.get('/api/tg/home')).body, ha = (await A.get('/api/tg/home')).body;
    expect(hv.role).toBe('Просмотр'); expect(hf.role).toBe('Финансы'); expect(hm.role).toBe('Менеджер'); expect(ha.role).toBe('Суперадмин');
    // Просмотр: ничего не согласует и не управляет
    expect(hv.inbox).toEqual({ requests: null, payments: null, fx: null, recon: expect.any(Number), changes: null, users: null, access: null });
    // Финансы: заявки, платежи, курсы; пользователей и систему не видит
    expect(hf.inbox.requests).toBeGreaterThanOrEqual(1);
    expect(hf.inbox).toMatchObject({ payments: expect.any(Number), fx: expect.any(Number), users: null, changes: null });
    // Менеджер: свою заявку согласовать не может — счётчиков согласования нет
    expect(hm.inbox).toMatchObject({ requests: null, payments: null, fx: null, users: null });
    // Суперадмин: всё
    expect(ha.inbox).toMatchObject({ requests: expect.any(Number), changes: expect.any(Number), users: expect.any(Number) });

    // Сервер проверяет права — даже если экран кто-то откроет вручную
    for (const u of ['/api/users', '/api/audit', '/api/system/status', '/api/sheet-sync/changes']) expect((await M.get(u)).status, u).toBe(403);
    expect((await V.get('/api/users')).status).toBe(403);
    expect((await V.get('/api/system/status')).status).toBe(403);
    expect((await F.get('/api/users')).status).toBe(403);
    expect((await F.get('/api/system/status')).status).toBe(403);
    expect((await M.post(`/api/payment-requests/${rq.body.id}/approve`)).status).toBe(403);
    expect((await V.get('/api/fx/rates')).status).toBe(200);
    expect((await V.post('/api/fx/fetch-cbu')).status).toBe(403);
    expect((await A.get('/api/users')).status).toBe(200);
    expect((await A.get('/api/system/status')).status).toBe(200);
    expect((await A.get('/api/audit?take=5')).status).toBe(200);

    // Финансист согласует заявку из мини-приложения
    const ap = await F.post(`/api/payment-requests/${rq.body.id}/approve`);
    expect(ap.status, JSON.stringify(ap.body)).toBe(201);
    expect(ap.body.status).toBe('APPROVED');
    expect((await F.get('/api/tg/home')).body.inbox.requests).toBe(hf.inbox.requests - 1);
  });

  it('самостоятельная регистрация: заявка из мини-приложения → администратору в бот → одобрение с ролью → вход, пароль для сайта; вход своим паролем подключает Telegram', async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    const bot = app.get(DocBotService);
    const { createHmac } = await import('node:crypto');
    const init = (tgId: number) => {
      const f: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: tgId, username: `u${tgId}` }) };
      const check = Object.keys(f).sort().map((k) => `${k}=${f[k]}`).join('\n');
      return new URLSearchParams({ ...f, hash: createHmac('sha256', createHmac('sha256', 'WebAppData').update('DOCTOKEN').digest()).update(check).digest('hex') }).toString();
    };
    const anon = () => request(app.getHttpServer());
    const base = 770000 + Math.floor(Math.random() * 1000) * 10;
    const adminTg = base + 1, newTg = base + 2, oldTg = base + 3, badTg = base + 4;
    const root = await prisma.user.findUniqueOrThrow({ where: { email: 'root@example.test' } });
    await prisma.telegramLink.upsert({ where: { telegramUserId: BigInt(adminTg) }, create: { telegramUserId: BigInt(adminTg), chatId: BigInt(adminTg), userId: root.id }, update: { userId: root.id } });
    const sessionOf = async (tgId: number) => {
      const r = await anon().post('/api/tg/auth').send({ initData: init(tgId) });
      return r;
    };

    // Новый человек: не подключён, заявки нет; бот на /start предлагает «Войти или зарегистрироваться» (мини-приложение)
    const first = await sessionOf(newTg);
    expect(first.status).toBe(403);
    expect(first.body).toMatchObject({ code: 'NOT_LINKED', request: null });
    calls.length = 0;
    await bot.handle({ update_id: 1, message: { message_id: 1, chat: { id: newTg, type: 'private' }, from: { id: newTg }, text: '/start' } } as any);
    expect(calls.at(-1)!.body.reply_markup.inline_keyboard[0][0]).toEqual({ text: '📝 Войти или зарегистрироваться', web_app: { url: 'https://pf.example.test/tg' } });

    // Заявка: проверка полей, подделка подписи
    expect((await anon().post('/api/tg/register').send({ initData: init(newTg), name: 'Ив', email: 'x' })).status).toBe(400);
    expect((await anon().post('/api/tg/register').send({ initData: init(newTg).replace(/hash=\w+/, 'hash=' + '0'.repeat(64)), name: 'Тестов Новый Сотрудник', email: 'a@b.cd' })).status).toBe(401);
    const email = `new-${uniq()}@example.test`;
    calls.length = 0;
    const reg = await anon().post('/api/tg/register').send({ initData: init(newTg), name: 'Тестов Новый Сотрудник', email: email.toUpperCase(), phone: '+998 90 000 00 00', note: 'Снабжение' });
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    expect(reg.body.request).toMatchObject({ status: 'PENDING', email, name: 'Тестов Новый Сотрудник' });
    expect(reg.body.notified).toBeGreaterThanOrEqual(1);
    // Администратору — заявка с кнопками ролей
    const note = calls.find((c) => c.method === 'sendMessage' && c.body.chat_id === adminTg)!;
    expect(note.body.text).toContain('Заявка на доступ');
    expect(note.body.text).toContain(email);
    const btns = note.body.reply_markup.inline_keyboard.flat() as { text: string; callback_data: string }[];
    expect(btns.map((b) => b.text)).toEqual(expect.arrayContaining(['✅ Менеджер', '✅ Финансы', '✅ Просмотр', '✅ Администратор', '✖ Отклонить']));
    expect(btns.some((b) => /Суперадмин/.test(b.text))).toBe(false);
    // Повторная отправка — та же заявка (исправление), а не вторая
    expect((await anon().post('/api/tg/register').send({ initData: init(newTg), name: 'Тестов Новый Сотрудник', email, note: 'Снабжение, склад' })).status).toBe(200);
    expect(await prisma.accessRequest.count({ where: { telegramUserId: BigInt(newTg), status: 'PENDING' } })).toBe(1);
    expect((await sessionOf(newTg)).body.request).toMatchObject({ status: 'PENDING' });

    // Менеджер заявки не видит и не одобряет
    const reqId = reg.body.request.id as string;
    expect((await get(mgr, '/api/tg/access-requests')).status).toBe(403);
    expect((await post(mgr, `/api/tg/access-requests/${reqId}/approve`).send({ role: 'ADMIN' })).status).toBe(403);
    // Список у администратора (сайт/мини-приложение)
    const list = await get(admin, '/api/tg/access-requests');
    expect(list.body.items.map((x: any) => x.id)).toContain(reqId);

    // Одобрение кнопкой в боте: «✅ Менеджер»
    const mgrBtn = btns.find((b) => b.text === '✅ Менеджер')!;
    calls.length = 0;
    await bot.handle({ update_id: 2, callback_query: { id: 'q', from: { id: adminTg }, data: mgrBtn.callback_data, message: { message_id: 9, chat: { id: adminTg, type: 'private' } } } } as any);
    const said = (id: number) => calls.filter((c) => c.method === 'sendMessage' && c.body.chat_id === id).map((c) => c.body.text as string);
    expect(said(adminTg).at(-1)).toContain('Доступ открыт');
    expect(said(newTg).at(-1)).toContain('Доступ открыт! Роль: Менеджер');
    // Повторное нажатие — уже обработана
    calls.length = 0;
    await bot.handle({ update_id: 3, callback_query: { id: 'q', from: { id: adminTg }, data: mgrBtn.callback_data, message: { message_id: 9, chat: { id: adminTg, type: 'private' } } } } as any);
    expect(said(adminTg).at(-1)).toMatch(/уже обработана/);

    // Сотрудник входит в мини-приложение; пароль для сайта задаёт сам — один раз
    const s1 = await sessionOf(newTg);
    expect(s1.status).toBe(200);
    expect(s1.body.user.permissions).toContain('payments.create');
    const tok = s1.body.token, csrf = s1.body.user.csrfToken;
    const g = (u: string) => anon().get(u).set('authorization', `Bearer ${tok}`);
    const p = (u: string) => anon().post(u).set('authorization', `Bearer ${tok}`).set('x-csrf-token', csrf);
    expect((await g('/api/tg/home')).body.role).toBe('Менеджер');
    expect((await g('/api/tg/me')).body).toEqual({ email, sitePasswordSet: false });
    expect((await p('/api/tg/site-password').send({ password: '12345678' })).status).toBe(400);   // слабый
    expect((await p('/api/tg/site-password').send({ password: 'Snab-Parol-2026!' })).status).toBe(200);
    expect((await g('/api/tg/me')).body.sitePasswordSet).toBe(true);
    expect((await p('/api/tg/site-password').send({ password: 'Other-Parol-2026!' })).status).toBe(403);   // второй раз — только на сайте с текущим
    expect((await login(email, 'Snab-Parol-2026!')).status).toBe(200);

    // Почта уже занята → одобрить нельзя
    const dup = await anon().post('/api/tg/register').send({ initData: init(badTg), name: 'Дубликатов Иван', email });
    const dupId = dup.body.request.id as string;
    const dupRes = await post(admin, `/api/tg/access-requests/${dupId}/approve`).send({ role: 'VIEWER' });
    expect(dupRes.status).toBe(409);
    // Отклонение с причиной → сотрудник видит причину
    calls.length = 0;
    expect((await post(admin, `/api/tg/access-requests/${dupId}/reject`).send({ reason: 'такой сотрудник уже есть' })).status).toBe(201);
    expect(said(badTg).at(-1)).toContain('такой сотрудник уже есть');
    expect((await sessionOf(badTg)).body.request).toMatchObject({ status: 'REJECTED', rejectReason: 'такой сотрудник уже есть' });

    // «У меня уже есть доступ»: почта и пароль сайта подключают Telegram
    const oldEmail = `old-${uniq()}@example.test`;
    await user(admin, oldEmail, { role: 'VIEWER' }, 'Старов Пётр');
    expect((await anon().post('/api/tg/link').send({ initData: init(oldTg), email: oldEmail, password: 'wrong-password-1' })).status).toBe(401);
    const ln = await anon().post('/api/tg/link').send({ initData: init(oldTg), email: oldEmail, password: PW + '2' });
    expect(ln.status, JSON.stringify(ln.body)).toBe(200);
    expect(ln.body.user.name).toBe('Старов Пётр');
    expect((await sessionOf(oldTg)).status).toBe(200);
    expect((await anon().post('/api/tg/link').send({ initData: init(oldTg), email: oldEmail, password: PW + '2' })).status).toBe(409);
    // Роль без записок: бот не «запрещает», а ведёт в приложение
    calls.length = 0;
    await bot.handle({ update_id: 4, message: { message_id: 1, chat: { id: oldTg, type: 'private' }, from: { id: oldTg }, text: '/start' } } as any);
    expect(calls.at(-1)!.body.text).toContain('Всё, что доступно вашей роли, — в приложении');
  });

  it('команды: /find, /debt, /week, /memos и кнопка «📝 Записка» из поиска; меню команд в Telegram', async () => {
    const { DocBotService, BOT_COMMANDS } = await import('../src/memos/doc-bot.service');
    const bot = app.get(DocBotService);
    const tag = uniq().toUpperCase();
    const a = await contract(`FIND-${tag}-1`, '1000', '400', '301000111');
    const b = await contract(`FIND-${tag}-2`, '2000', '2000');
    await prisma.contract.update({ where: { id: a }, data: { goods: `Арматура ${tag}` } });
    expect(BOT_COMMANDS.map((c) => c.command)).toEqual(['app', 'find', 'debt', 'week', 'memos', 'pay', 'nakl', 'akt', 'price', 'remind', 'me', 'exec', 'cancel', 'help']);

    calls.length = 0;
    await bot.handle(msg({ text: `/find FIND-${tag}` }));
    const found = calls.filter((c) => c.method === 'sendMessage').at(-1)!.body;
    expect(found.text).toMatch(new RegExp(`найдено 2`));
    expect(found.text).toMatch(/Сумма 1 000 · оплачено 400 · долг 600 UZS/);
    expect(found.text).toMatch(/оплачен полностью UZS/);
    expect(found.text.indexOf(`FIND-${tag}-1`)).toBeLessThan(found.text.indexOf(`FIND-${tag}-2`));   // с долгом — первым
    expect(found.text).toContain(`https://pf.example.test/contracts/${a}`);
    const kb = found.reply_markup.inline_keyboard.flat();
    expect(kb).toEqual([expect.objectContaining({ callback_data: `memo:${a}` })]);   // записка — только по договору с долгом
    await bot.handle(msg({ text: `/find арматура ${tag}` }));
    expect(texts().at(-1)).toMatch(/найдено 1/);
    await bot.handle(msg({ text: '/find' }));
    expect(texts().at(-1)).toMatch(/Что найти\? Напишите номер договора, поставщика/);
    await bot.handle(msg({ text: `арматура ${tag}` }));   // следующее сообщение — это запрос
    expect(texts().at(-1)).toMatch(/🔎 «арматура .*»: найдено 1/);

    // Кнопка из поиска открывает расчёт записки
    await bot.handle({ update_id: Math.floor(Math.random() * 1e9), callback_query: { id: 'q', from: { id: chat }, data: `memo:${a}`, message: { message_id: 9, chat: { id: chat, type: 'private' } } } });
    expect(texts().at(-1)).toMatch(/Остаток к оплате: 600 UZS[\s\S]*Сколько оплачиваем\?/);

    // Долг поставщику
    const sup = (await prisma.contract.findUniqueOrThrow({ where: { id: a }, include: { supplier: true } })).supplier.name;
    await bot.handle(msg({ text: `/debt ${sup}` }));
    expect(texts().at(-1)).toMatch(new RegExp(`💰 Долг по «.*»: .*UZS`));
    await bot.handle(msg({ text: '/debt' }));
    expect(texts().at(-1)).toMatch(/💰 Общий долг: .*\nДоговоров с долгом: \d+, поставщиков: \d+/);

    // План на неделю (Ташкент)
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const { weekOfDate } = await import('@pf/shared');
    const w = weekOfDate(today);
    await prisma.planEntry.create({ data: { contractId: a, year: w.year, month: w.month, week: w.week, amount: '600', currency: 'UZS', source: 'MANUAL', note: 'остаток' } });
    await bot.handle(msg({ text: '/week' }));
    expect(texts().at(-1)).toMatch(new RegExp(`📅 W${w.week} .* ${w.year} \\(\\d+–\\d+\\): платежей \\d+`));
    expect(texts().at(-1)).toMatch(new RegExp(`№FIND-${tag}-1 — 600 UZS \\(остаток\\)`));
    await bot.handle(msg({ text: '/week next' }));
    expect(texts().at(-1)).not.toMatch(new RegExp(`FIND-${tag}-1`));

    // Мои записки
    await bot.handle(msg({ text: '/memos' }));
    expect(texts().at(-1)).toMatch(/🗂 Ваши последние записки:[\s\S]*🖨 https:\/\/pf\.example\.test\/api\/memos\/p\//);
    void b;
  });

  it('«Мои записки» в боте показывают оплату по заявке: частично — сколько из суммы, затем полностью', async () => {
    const id = await contract(`BOTPAY-${uniq()}`, '1000', '0');
    const memo = (await post(mgr, '/api/memos').send({ contractId: id, option: 'rest' })).body;
    const mine = async () => (await app.get(MemosServiceRef()).botMyMemos(mgr.id, 50)).find((m) => m.number === memo.number)!;
    expect((await mine()).payState).toBe('NONE');
    await prisma.sheetChange.create({ data: { sourceId: 'test', contractId: id, kind: 'PAID', field: 'Оплачено', fromValue: '0.00', toValue: '400.00', at: new Date(Date.now() + 1000) } });
    expect(await mine()).toMatchObject({ payState: 'PARTIAL', paid: [{ currency: 'UZS', amount: '400.00' }] });
    await prisma.sheetChange.create({ data: { sourceId: 'test', contractId: id, kind: 'PAID', field: 'Оплачено', fromValue: '400.00', toValue: '1000.00', at: new Date(Date.now() + 2000) } });
    expect((await mine()).payState).toBe('PAID');
  });
});

describe('удаление договора (право «Удаление договоров»)', () => {
  it('по умолчанию — у суперадмина и администратора (не у менеджера); записки удаляются вместе с договором; с платежами — нельзя', async () => {
    const del = (sess: S, u: string) => sess.agent.delete(u).set('x-csrf-token', sess.csrf);
    const id = await contract(`DEL-${uniq()}`, '1000000', '0');
    const memo = (await post(mgr, '/api/memos').send({ contractId: id, option: 'rest' })).body;
    expect(memo.number).toBeTruthy();
    expect((await get(mgr, `/api/contracts/${id}/delete-check`)).status).toBe(403);
    expect((await del(mgr, `/api/contracts/${id}`)).status).toBe(403);
    const adm = await user(admin, `memo-adm-${uniq()}@example.test`, { role: 'ADMIN' });
    const chk = (await get(adm, `/api/contracts/${id}/delete-check`)).body;
    expect(chk).toMatchObject({ blockers: [], memos: [memo.number], requests: 1 });
    const r = await del(adm, `/api/contracts/${id}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await prisma.contract.count({ where: { id } })).toBe(0);
    expect(await prisma.paymentMemo.count({ where: { number: memo.number } })).toBe(0);
    expect(await prisma.paymentRequest.count({ where: { contractId: id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'contract.delete', entityId: id } })).toBe(1);

    // с платежом — только архив
    const id2 = await contract(`DEL-${uniq()}`, '1000000', '0');
    const pay = await post(admin, '/api/payments').send({ contractId: id2, paymentDate: '2026-12-01', amount: '100', idempotencyKey: randomUUID() });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect((await get(admin, `/api/contracts/${id2}/delete-check`)).body.blockers[0]).toMatch(/есть платежи \(1\)/);
    const r2 = await del(admin, `/api/contracts/${id2}`);
    expect(r2.status).toBe(409); expect(r2.body.message).toMatch(/Удалить нельзя: по договору есть платежи.*архив/);
    expect(await prisma.contract.count({ where: { id: id2 } })).toBe(1);

    // Массово: удаляются только те, что можно; остальные — с причиной
    const id3 = await contract(`DEL-${uniq()}`, '1000000', '0');
    expect((await post(mgr, '/api/contracts/bulk').send({ action: 'delete', ids: [id3] })).status).toBe(403);
    const b = await post(adm, '/api/contracts/bulk').send({ action: 'delete', ids: [id2, id3] });
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    expect(b.body).toMatchObject({ updated: 1, skipped: 1, blocked: [{ id: id2, reason: expect.stringMatching(/есть платежи/) }] });
    expect(await prisma.contract.count({ where: { id: { in: [id2, id3] } } })).toBe(1);
  });
});

describe('удаление отменённой служебной записки', () => {
  it('только отменённую, без оплаты, только с правом «Удаление отменённых записок» (админ — да, менеджер — нет); заявки удаляются вместе с ней', async () => {
    const del = (sess: S, u: string) => sess.agent.delete(u).set('x-csrf-token', sess.csrf);
    const adm = await user(admin, `mdel-adm-${uniq()}@example.test`, { role: 'ADMIN' });
    const id = await contract(`MDEL-${uniq()}`, '1000000', '0');
    const memo = (await post(mgr, '/api/memos').send({ contractId: id, option: 'rest' })).body;
    const req = await prisma.paymentMemo.findUniqueOrThrow({ where: { id: memo.id }, select: { requestId: true } });
    expect((await del(adm, `/api/memos/${memo.id}`)).status).toBe(400);              // ещё действует — сначала отменить
    expect((await post(mgr, `/api/memos/${memo.id}/cancel`)).status).toBe(204);
    expect((await del(mgr, `/api/memos/${memo.id}`)).status).toBe(403);              // у менеджера права нет
    expect((await del(adm, `/api/memos/${memo.id}`)).status).toBe(204);
    expect(await prisma.paymentMemo.count({ where: { id: memo.id } })).toBe(0);
    expect(await prisma.paymentRequest.count({ where: { id: req.requestId! } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'memo.delete', entityId: memo.id } })).toBe(1);

    // с оплатой — нельзя
    const id2 = await contract(`MDEL-${uniq()}`, '1000000', '0');
    const memo2 = (await post(mgr, '/api/memos').send({ contractId: id2, option: 'rest' })).body;
    const r2 = await prisma.paymentMemo.findUniqueOrThrow({ where: { id: memo2.id }, select: { requestId: true } });
    await post(mgr, `/api/memos/${memo2.id}/cancel`);
    await prisma.paymentRequest.update({ where: { id: r2.requestId! }, data: { status: 'PAID', paidAt: new Date() } });
    const x = await del(adm, `/api/memos/${memo2.id}`);
    expect(x.status).toBe(409); expect(x.body.message).toMatch(/есть оплата/);
    expect(await prisma.paymentMemo.count({ where: { id: memo2.id } })).toBe(1);
  });
});

describe('удаление пользователя', () => {
  it('не входит, исчезает из списка, email свободен, имя остаётся в истории; договоры передаются другому; себя и последнего суперадмина — нельзя; админ не трогает суперадмина', async () => {
    const del = (sess: S, u: string) => sess.agent.delete(u).set('x-csrf-token', sess.csrf);
    const adm = await user(admin, `udel-adm-${uniq()}@example.test`, { role: 'ADMIN' });
    const email = `udel-mgr-${uniq()}@example.test`;
    const m = await user(admin, email, { role: 'MANAGER' });
    const heir = await user(admin, `udel-heir-${uniq()}@example.test`, { role: 'MANAGER' });
    const sid = (await post(admin, '/api/suppliers').send({ name: `TESTOV UDEL ${uniq()}` })).body.id;
    const c = await post(m, '/api/contracts').send({ supplierId: sid, number: `UD-${uniq()}`, amount: '1000', currency: 'UZS', openingPaid: '0' });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    await prisma.telegramLink.create({ data: { userId: m.id, telegramUserId: BigInt(Date.now()) * 10n + 7n, chatId: 1n } });

    expect((await get(mgr, `/api/users/${m.id}/delete-check`)).status).toBe(403);
    expect((await del(adm, `/api/users/${adm.id}`)).status).toBe(400);   // себя — нельзя
    const root = await prisma.user.findFirstOrThrow({ where: { role: 'SUPER_ADMIN', deletedAt: null } });
    expect((await del(adm, `/api/users/${root.id}`)).status).toBe(403);   // админ — не суперадмина
    expect((await get(adm, `/api/users/${m.id}/delete-check`)).body).toMatchObject({ contracts: 1 });

    const r = await del(adm, `/api/users/${m.id}`).send({ transferTo: heir.id });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ ok: true, contracts: 1 });
    expect((await get(m, '/api/auth/me')).status).toBe(401);                       // сеансы закрыты
    expect((await login(email, PW + '2')).status).toBe(401);                       // войти нельзя
    expect(((await get(adm, '/api/users')).body as { id: string }[]).some((x) => x.id === m.id)).toBe(false);
    expect(await prisma.contract.findUniqueOrThrow({ where: { id: c.body.id } })).toMatchObject({ createdById: heir.id });
    expect(await prisma.telegramLink.count({ where: { userId: m.id } })).toBe(0);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ name: expect.stringContaining('udel-mgr'), isActive: false });
    expect(await prisma.auditLog.count({ where: { action: 'user.delete', entityId: m.id } })).toBe(1);
    expect((await post(adm, '/api/users').send({ email, name: 'Новый', role: 'MANAGER', password: PW })).status).toBe(201);   // email свободен
    expect((await del(adm, `/api/users/${m.id}`)).status).toBe(404);               // уже удалён
  });
});

async function contractDocx(number: string, inn = '399000222') {
  const zip = new JSZip();
  zip.file('word/document.xml', `<w:document><w:body><w:p><w:r><w:t>ДОГОВОР ПОСТАВКИ № ${number}</w:t></w:r></w:p><w:p><w:r><w:t>от 01.12.2026 ООО "WEB SUPPLIER" ИНН ${inn}</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>Общая сумма договора составляет 100 000 000 сум.</w:t></w:r></w:p><w:p><w:r><w:t>Порядок оплаты: 30% предоплата, оставшиеся 70% оплаты после поставки.</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('договор из файла на сайте', () => {
  it('файл находит договор, прикрепляется к его «Документам» (без дублей), график — из файла; записка ссылается на файл', async () => {
    const num = `WB-${uniq()}`;
    const id = await contract(num, '100000000', '0', '399000222');
    const file = await contractDocx(num);
    expect((await post(viewer, '/api/memos/read-file').attach('file', file, 'договор.docx')).status).toBe(403);
    const r = await post(mgr, '/api/memos/read-file').attach('file', file, 'договор.docx');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ contract: { id, number: num }, token: null, mismatch: [] });
    expect(r.body.extracted.paymentTerms).toHaveLength(2);
    const docs = await prisma.contractDocument.findMany({ where: { contractId: id, deletedAt: null } });
    expect(docs).toEqual([expect.objectContaining({ id: r.body.documentId, filename: 'договор.docx' })]);
    expect((await get(admin, `/api/contracts/${id}`)).body.documents).toHaveLength(1);
    const s = (await get(mgr, `/api/memos/suggest?contractId=${id}`)).body;
    expect(s.terms.map((t: any) => t.percent)).toEqual([30, 70]);
    expect(s.documents).toEqual([{ id: r.body.documentId, filename: 'договор.docx' }]);
    expect(s.options[0]).toMatchObject({ key: 'term', percent: '30' });

    // Тот же файл ещё раз — второй копии в документах нет
    const again = await post(mgr, '/api/memos/read-file').attach('file', file, 'договор (1).docx');
    expect(again.body.documentId).toBe(r.body.documentId);
    expect(await prisma.contractDocument.count({ where: { contractId: id, deletedAt: null } })).toBe(1);

    // Записка: документ должен быть от этого договора
    const other = await contract(`WB-${uniq()}`, '5000', '0');
    expect((await post(mgr, '/api/memos').send({ contractId: other, option: 'rest', documentId: r.body.documentId })).status).toBe(400);
    const m = await post(mgr, '/api/memos').send({ contractId: id, option: 'term', documentId: r.body.documentId });
    expect(m.status, JSON.stringify(m.body)).toBe(201);
    expect((await prisma.paymentMemo.findUniqueOrThrow({ where: { id: m.body.id } })).documentId).toBe(r.body.documentId);

    // Файл к выбранному вручную договору с другим номером — предупреждение
    const w = await post(mgr, '/api/memos/read-file').field('contractId', other).attach('file', file, 'x.docx');
    expect(w.body.contract.id).toBe(other);
    expect(w.body.mismatch.join(' ')).toMatch(new RegExp(`№${num}`));
  });

  it('договор не найден: файл ждёт выбора и прикрепляется к выбранному; чужой или повторный токен не работает', async () => {
    const r = await post(mgr, '/api/memos/read-file').attach('file', await contractDocx(`NF-${uniq()}`), 'n.docx');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ contract: null, documentId: null, candidates: [] });
    expect(r.body.token).toBeTruthy();
    const id = await contract(`NF-${uniq()}`, '100000000', '0');
    expect((await post(admin, '/api/memos/attach-file').send({ token: r.body.token, contractId: id })).status).toBe(400);   // чужой
    const a = await post(mgr, '/api/memos/attach-file').send({ token: r.body.token, contractId: id });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.contract.id).toBe(id);
    expect(a.body.mismatch.join(' ')).toMatch(/№NF-/);
    expect(await prisma.contractDocument.count({ where: { contractId: id, deletedAt: null } })).toBe(1);
    expect((await post(mgr, '/api/memos/attach-file').send({ token: r.body.token, contractId: id })).status).toBe(400);   // повторно
    expect((await post(mgr, '/api/memos/read-file').attach('file', Buffer.from('PK'), 'x.xlsx')).status).toBe(400);
  });
});

describe('страница «Загрузить договор» (mode=upload)', () => {
  it('найденный договор не прикрепляется сам — пользователь выбирает; новый создаётся с правками (сумма до тийинов, исполнитель), файл — в документах', async () => {
    const num = `UP-${uniq()}`;
    const id = await contract(num, '100000000', '0', '399000222');
    const r = await post(mgr, '/api/memos/read-file').field('mode', 'upload').attach('file', await contractDocx(num), 'up.docx');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ contract: null, documentId: null, candidates: [{ id, sure: true }] });
    expect(r.body.executor).toHaveProperty('choices');
    expect(await prisma.contractDocument.count({ where: { contractId: id, deletedAt: null } })).toBe(0);
    const a = await post(mgr, '/api/memos/attach-file').send({ token: r.body.token, contractId: id });
    expect(a.body).toMatchObject({ contract: { id }, mismatch: [] });

    const n2 = `UP-${uniq()}`;
    const r2 = await post(mgr, '/api/memos/read-file').field('mode', 'upload').attach('file', await contractDocx(n2, '399000444'), 'new.docx');
    expect(r2.body).toMatchObject({ candidates: [], extracted: { contractNumber: n2, amount: '100000000', currency: 'UZS' } });
    const bad = await post(mgr, '/api/memos/attach-file').send({ token: r2.body.token, create: true, fields: { amount: '3 740 400,02' } });
    expect(bad.status).toBe(400);   // сумма — числом с точкой; токен не израсходован
    const c = await post(mgr, '/api/memos/attach-file').send({ token: r2.body.token, create: true, executor: 'TESTOV ISPOLNITEL',
      fields: { amount: '3740400.02', orderNo: 'Завод (тест)', contractDate: '2026-12-23', goods: 'Блоки из пенопласта' } });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    const row = await prisma.contract.findUniqueOrThrow({ where: { id: c.body.contract.id }, include: { documents: true } });
    expect(row).toMatchObject({ project: 'Завод (тест)', executor: 'TESTOV ISPOLNITEL', goods: 'Блоки из пенопласта', currency: 'UZS', createdById: mgr.id });
    expect(row.amount.toFixed(2)).toBe('3740400.02');
    expect(row.number).toContain(n2);
    expect(row.documents).toHaveLength(1);
    expect((await get(mgr, '/api/tg/executor')).body.current).toBe('TESTOV ISPOLNITEL');   // запомнил, как в боте
  });
});

describe('договор из файла: сопоставление с реестром', () => {
  it('похожий номер другого поставщика не берётся; тот же номер у другого поставщика — только по выбору; номер внутри «Спецификация … к договору №» находится', async () => {
    const n = String(10000 + Math.floor(Math.random() * 89999));
    const short = await contract(`Договор №${n}`, '31000000', '0');                       // другой поставщик, номер — начало номера из файла
    const r1 = await post(mgr, '/api/memos/read-file').attach('file', await contractDocx(`${n}3-8`), 'a.docx');
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    expect(r1.body).toMatchObject({ contract: null, documentId: null, candidates: [] });
    expect(await prisma.contractDocument.count({ where: { contractId: short } })).toBe(0);
    expect((await prisma.contract.findUnique({ where: { id: short } }))!.paymentTerms).toBeNull();

    const same = `SN-${uniq()}`;
    const otherSup = await contract(same, '100000000', '0');                               // номер тот же, поставщик в файле другой
    const r2 = await post(mgr, '/api/memos/read-file').attach('file', await contractDocx(same), 'b.docx');
    expect(r2.body).toMatchObject({ contract: null, candidates: [{ id: otherSup }] });
    expect(r2.body.token).toBeTruthy();
    expect(await prisma.contractDocument.count({ where: { contractId: otherSup } })).toBe(0);

    const k = `${n}-8`;
    const spec = await contract(`СПЕЦИФИКАЦИЯ № 1 от 12.11.2026 года\n к договору поставки № ${k}`, '100000000', '0', '399000222');
    const r3 = await post(mgr, '/api/memos/read-file').attach('file', await contractDocx(k), 'c.docx');
    expect(r3.body).toMatchObject({ contract: { id: spec }, token: null, mismatch: [] });
  });
});

describe('контрагенты: что продаёт', () => {
  it('поиск по товару в любой форме слова: «краской» находит «краска» и «Товар» договоров', async () => {
    const tag = uniq();
    const sup = await post(admin, '/api/suppliers').send({ name: `ООО "PAINT ${tag}"` });
    expect((await s_patch(admin, `/api/suppliers/${sup.body.id}`).send({ products: `краска ${tag}, грунтовка` })).status).toBe(200);
    const c = await post(admin, '/api/contracts').send({ supplierId: sup.body.id, number: `P-${tag}`, goods: `Эмаль ПФ-115 ${tag}`, amount: '10', currency: 'UZS', openingPaid: '0' });
    expect(c.status).toBe(201);
    const find = async (q: string) => (await get(admin, `/api/suppliers?q=${encodeURIComponent(q)}`)).body.items.map((x: any) => x.id);
    expect(await find(`краской ${tag}`)).toEqual([sup.body.id]);
    expect(await find(`эмали ${tag}`)).toEqual([sup.body.id]);
    expect(await find(`грунтовки ${tag}`)).toEqual([sup.body.id]);
    expect(await find(`кирпич ${tag}`)).toEqual([]);
    const row = (await get(admin, `/api/suppliers?q=${encodeURIComponent(`эмаль ${tag}`)}`)).body.items[0];
    expect(row.goods[0]).toBe(`Эмаль ПФ-115 ${tag}`);
    expect(row.goods).toContain('грунтовка');
    expect((await get(admin, `/api/suppliers/${sup.body.id}`)).body).toMatchObject({ products: `краска ${tag}, грунтовка`, goods: [`Эмаль ПФ-115 ${tag}`] });
  });
});

describe('мгновенные обновления', () => {
  it('поток событий сообщает версию данных и присылает новую после изменения', async () => {
    const got: string[] = [];
    let req: any;
    const done = new Promise<void>((resolve, reject) => {
      req = admin.agent.get('/api/sheet-sync/stream').buffer(false).parse((res, cb) => {
        expect(res.headers['content-type']).toMatch(/text\/event-stream/);
        res.on('data', (ch: Buffer) => {
          for (const m of ch.toString().matchAll(/data: (\d+)/g)) got.push(m[1]!);
          if (got.length === 1) prisma.auditLog.create({ data: { action: 'test.live', entity: 'Test' } }).then(() => undefined, reject);   // любое изменение пишет в журнал
          if (got.length >= 2) { resolve(); (res as any).destroy(); }
        });
        res.on('error', () => undefined); res.on('close', () => cb(null, null));
      });
      req.end(() => undefined);
      setTimeout(() => reject(new Error(`нет событий: ${got.join(',')}`)), 8000);
    });
    await done;
    expect(Number(got[1])).toBeGreaterThan(Number(got[0]));
    expect((await request(app.getHttpServer()).get('/api/sheet-sync/stream').timeout(3000)).status).toBe(401);
  });
});

describe('доп. соглашения к договорам и спецификациям', () => {
  const del = (sess: S, u: string) => sess.agent.delete(u).set('x-csrf-token', sess.csrf);
  it('сумма меняется сразу; цепочка видна; ниже оплаченного — только с подтверждением; отмена последнего возвращает сумму; права', async () => {
    const id = await contract(`AMD-${uniq()}`, '1000', '300');
    expect((await post(viewer, `/api/contracts/${id}/amendments`).send({ amount: '1200' })).status).toBe(403);
    const other = await user(admin, `amd-other-${uniq()}@example.test`, { role: 'MANAGER' });
    expect((await post(other, `/api/contracts/${id}/amendments`).send({ amount: '1200' })).status).toBe(404);   // чужой договор менеджеру не виден
    expect((await post(mgr, `/api/contracts/${id}/amendments`).send({})).status).toBe(400);
    const a1 = await post(mgr, `/api/contracts/${id}/amendments`).send({ number: '1', date: '2026-12-20', delta: '+200', note: 'доп. объём' });
    expect(a1.status, JSON.stringify(a1.body)).toBe(201);
    expect(a1.body).toMatchObject({ amountBefore: '1000.00', amountAfter: '1200.00', overpaid: null });
    let c = (await get(mgr, `/api/contracts/${id}`)).body;
    expect(c).toMatchObject({ amount: '1200.00', debt: '900.00', state: 'PARTIAL' });
    // меньше оплаченного (300) — 409 без подтверждения
    const low = await post(mgr, `/api/contracts/${id}/amendments`).send({ number: '2', amount: '250' });
    expect(low.status).toBe(409);
    expect(low.body.message).toMatch(/переплата 50/);
    const a2 = await post(mgr, `/api/contracts/${id}/amendments`).send({ number: '2', amount: '250', confirmOverpaid: true });
    expect(a2.body).toMatchObject({ amountAfter: '250.00', overpaid: '50.00' });
    expect((await get(mgr, `/api/contracts/${id}`)).body.state).toBe('OVERPAID');
    const list = (await get(viewer, `/api/contracts/${id}/amendments`)).body.items;
    expect(list.map((x: any) => [x.number, x.delta, x.canCancel])).toEqual([['1', '200.00', false], ['2', '-950.00', true]]);
    // отменить можно только последнее
    expect((await del(mgr, `/api/contracts/${id}/amendments/${a1.body.id}`)).status).toBe(400);
    expect((await del(mgr, `/api/contracts/${id}/amendments/${a2.body.id}`)).body).toEqual({ amount: '1200.00' });
    c = (await get(mgr, `/api/contracts/${id}`)).body;
    expect(c.amount).toBe('1200.00');
    expect((await get(mgr, `/api/contracts/${id}/amendments`)).body.items.map((x: any) => [x.number, !!x.cancelledAt, x.canCancel])).toEqual([['1', false, true], ['2', true, false]]);
    expect(await prisma.auditLog.count({ where: { entityId: id, action: { in: ['contract.amendment', 'contract.amendment_cancel'] } } })).toBe(3);
  });

  it('страница «Загрузить договор»: файл доп. соглашения находит договор, договор из него не создаётся, сумма меняется и файл — в «Документах»', async () => {
    const num = `WA-${uniq()}`;
    const id = await contract(num, '100000000', '0', '399000777');
    const zip = new JSZip();
    zip.file('word/document.xml', `<w:document><w:body><w:p><w:r><w:t>ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 2 от 05.01.2027</w:t></w:r></w:p><w:p><w:r><w:t>к ДОГОВОРУ ПОСТАВКИ № ${num} от 01.12.2026</w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>ООО "WEB SUPPLIER" ИНН 399000777</w:t></w:r></w:p><w:p><w:r><w:t>1. Общая сумма договора составляет 125 000 000,50 сум.</w:t></w:r></w:p></w:body></w:document>`);
    const r = await post(mgr, '/api/memos/read-file').field('mode', 'upload').attach('file', await zip.generateAsync({ type: 'nodebuffer' }), 'доп2.docx');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.extracted).toMatchObject({ amendmentNo: '2', amendmentDate: '2027-01-05', contractNumber: num, amount: '125000000.50' });
    expect(r.body.canCreate).toBe(false);
    expect(r.body.candidates.map((c: any) => c.id)).toContain(id);
    // ошибка в сумме — файл остаётся в ожидании, можно исправить и повторить
    const bad = await post(mgr, '/api/memos/attach-file').send({ token: r.body.token, contractId: id, amendment: { number: '2', date: '2027-01-05' } });
    expect(bad.status).toBe(400);
    const ok = await post(mgr, '/api/memos/attach-file').send({ token: r.body.token, contractId: id, amendment: { number: '2', date: '2027-01-05', amount: '125000000.50' } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.amendment).toMatchObject({ amountBefore: '100000000.00', amountAfter: '125000000.50' });
    expect(ok.body.mismatch).toEqual([]);
    const a = await prisma.contractAmendment.findFirstOrThrow({ where: { contractId: id } });
    expect(a.documentId).toBe(ok.body.documentId);
    expect((await prisma.contract.findUniqueOrThrow({ where: { id } })).amount.toFixed(2)).toBe('125000000.50');
  });

  it('распознавание доп. соглашения по тексту: номер, дата, изменение суммы; упоминание внутри договора — не соглашение', () => {
    expect(docAmendment('ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 2 от 10.01.2027\nк Договору № 1520 от 13.08.2025\nОбщая сумма договора составляет 120 000 000 сум')).toEqual({ no: '2', date: '2027-01-10', delta: null });
    expect(docAmendment('г. Ташкент\nДополнительное соглашение №3 к Спецификации № ЦАЦБ-004973\n«10» января 2027 г.\nУвеличить общую сумму спецификации на 20 000 000,00 сум')).toMatchObject({ no: '3', delta: '20000000.00' });
    expect(docAmendment('Qo‘shimcha kelishuv № 1\nshartnoma № 77 ga\nSumma kamaytirilsin')).toMatchObject({ no: '1' });
    expect(docAmendment('Қўшимча келишув\nшартнома № 5 га')).toMatchObject({ no: 'б/н' });
    expect(docAmendment('ДОГОВОР ПОСТАВКИ № 15\nот 01.12.2026\nПоставщик\nПокупатель\n5. Все изменения оформляются дополнительным соглашением сторон.')).toBeNull();
    const t = parseContractText('ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 1 от 15.12.2026\nк Спецификации № 7 к Договору № 1520 от 09.06.2026\n1. Уменьшить общую сумму спецификации на 1 200 000.00 сум.');
    expect(t).toMatchObject({ amendmentNo: '1', amendmentDate: '2026-12-15', specNo: '7', contractNumber: '1520', amountDelta: '-1200000.00', amount: null });
  });
});

describe('удобство: напоминания в Telegram, статус записки, комментарии, выгрузка, поиск', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const chat = 777000 + Math.floor(Math.random() * 1000);
  const sentTo = (c: number) => calls.filter((x) => x.method === 'sendMessage' && Number(x.body.chat_id) === c);
  const waitMsg = async (c: number, re: RegExp) => { for (let i = 0; i < 100; i++) { const m = sentTo(c).find((x) => re.test(x.body.text)); if (m) return m; await sleep(20); } throw new Error(`нет сообщения ${re} в чат ${c}: ${sentTo(c).map((x) => x.body.text).join(' | ')}`); };
  let m2: S & { id: string };
  let bot: any;
  const press = (data: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), callback_query: { id: 'r', from: { id: chat }, data, message: { message_id: 9, chat: { id: chat, type: 'private' } } } });
  const say = (text: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, chat: { id: chat, type: 'private' }, from: { id: chat, username: 'remind' }, text } });

  beforeAll(async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    bot = app.get(DocBotService);
    m2 = await user(admin, `remind-mgr-${uniq()}@example.test`, { role: 'MANAGER' }, 'TESTOV Remind');
    await put(m2, '/api/memos/profile').send({ name: 'TESTOV Remind', phone: '90 000 00 01', start: `R${uniq().slice(0, 4).toUpperCase()}-100` });
    const link = await post(m2, '/api/memos/telegram/link');
    await say(`/start ${link.body.code}`);
  });

  it('утреннее напоминание: просрочено и план недели по своим договорам; кнопки «Записка»; выключить и включить (бот и сайт)', async () => {
    const { ReminderService, tzToday } = await import('../src/memos/reminder.service');
    const { AnalyticsService } = await import('../src/analytics/analytics.service');
    const { weekOfDate } = await import('@pf/shared');
    const id = await contract(`RMD-${uniq()}`, '10000000', '0', undefined, m2);
    const w = weekOfDate(tzToday(), await app.get(AnalyticsService).weekBounds());
    await prisma.planEntry.createMany({ data: [
      { contractId: id, year: w.year - 1, month: 1, week: 1, amount: '3000000', currency: 'UZS', source: 'MANUAL' },   // давно прошедшая неделя — просрочено
      { contractId: id, year: w.year, month: w.month, week: w.week, amount: '2000000', currency: 'UZS', source: 'MANUAL' }, // текущая неделя
    ] });
    const r = await app.get(ReminderService).build(m2.id);
    expect(r.overdue).toEqual([expect.objectContaining({ contractId: id, amount: '3000000.00' })]);
    expect(r.week).toEqual([expect.objectContaining({ contractId: id, amount: '2000000.00' })]);

    calls.length = 0;
    await bot.sendReminders();
    const m = sentTo(chat).at(-1)!;
    expect(m.body.text).toMatch(/TESTOV Remind, ваши платежи/);
    expect(m.body.text).toMatch(/Просрочено — 1 \(3 000 000 UZS\)/);
    expect(m.body.text).toMatch(/На этой неделе.*— 1 \(2 000 000 UZS\)/);
    const kb = m.body.reply_markup.inline_keyboard.flat();
    expect(kb).toEqual(expect.arrayContaining([expect.objectContaining({ callback_data: `memo:${id}` }), expect.objectContaining({ callback_data: 'rem:off' })]));

    // Выключить кнопкой — больше не приходит; /remind показывает состояние
    await press('rem:off');
    expect(sentTo(chat).at(-1)!.body.text).toMatch(/Напоминания выключены/);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: m2.id } })).botReminders).toBe(false);
    calls.length = 0;
    await bot.sendReminders();
    expect(sentTo(chat)).toHaveLength(0);
    await say('/remind');
    expect(sentTo(chat).at(-1)!.body.reply_markup.inline_keyboard.flat()).toEqual(expect.arrayContaining([expect.objectContaining({ callback_data: 'rem:on' }), expect.objectContaining({ callback_data: 'rem:now' })]));
    await press('rem:now');
    expect(sentTo(chat).at(-1)!.body.text).toMatch(/Просрочено/);

    // Включить на сайте
    expect((await get(m2, '/api/memos/telegram')).body.reminders).toBe(false);
    const on = await put(m2, '/api/memos/telegram/reminders').send({ enabled: true });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect((await get(m2, '/api/memos/telegram')).body.reminders).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: 'telegram.reminders', userId: m2.id } })).toBe(2);
  });

  it('статус записки — автору в Telegram: согласована, отклонена с причиной, оплачена, поступила оплата; своё действие не присылается', async () => {
    const id = await contract(`ST-${uniq()}`, '5000000', '0', undefined, m2);
    const memo = (await post(m2, '/api/memos').send({ contractId: id, option: 'rest' })).body;
    const reqId = (await prisma.paymentMemo.findUniqueOrThrow({ where: { id: memo.id } })).requestId!;
    calls.length = 0;
    expect((await post(admin, `/api/payment-requests/${reqId}/approve`)).status).toBe(201);
    const a = await waitMsg(chat, /согласована/);
    expect(a.body.text).toContain(memo.number);
    expect(a.body.text).toMatch(/5 000 000 UZS/);
    expect(a.body.reply_markup.inline_keyboard.flat()).toEqual(expect.arrayContaining([expect.objectContaining({ url: expect.stringContaining('/api/memos/p/') })]));
    expect((await post(admin, `/api/payment-requests/${reqId}/paid`).send({ note: 'оплачено п/п 15' })).status).toBe(201);
    expect((await waitMsg(chat, /оплачена/)).body.text).toMatch(/Примечание: оплачено п\/п 15/);

    const id2 = await contract(`ST-${uniq()}`, '4000000', '0', undefined, m2);
    const memo2 = (await post(m2, '/api/memos').send({ contractId: id2, option: 'rest' })).body;
    const req2 = (await prisma.paymentMemo.findUniqueOrThrow({ where: { id: memo2.id } })).requestId!;
    expect((await post(admin, `/api/payment-requests/${req2}/reject`).send({ reason: 'нет счёта-фактуры' })).status).toBe(201);
    expect((await waitMsg(chat, /отклонена/)).body.text).toMatch(/Причина: нет счёта-фактуры/);

    // Подтверждённый платёж по договору с открытой заявкой
    const id3 = await contract(`ST-${uniq()}`, '6000000', '0', undefined, m2);
    const memo3 = (await post(m2, '/api/memos').send({ contractId: id3, option: 'rest' })).body;
    const fin = await user(admin, `st-fin-${uniq()}@example.test`, { role: 'FINANCE' });
    const p = await post(fin, '/api/payments').send({ contractId: id3, paymentDate: new Date().toISOString().slice(0, 10), amount: '1000000', kind: 'PAYMENT', submit: true, idempotencyKey: randomUUID() });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    if (p.body.status === 'DRAFT') await post(fin, `/api/payments/${p.body.id}/submit`);
    expect((await post(admin, `/api/payments/${p.body.id}/approve`).send({})).status).toBe(201);
    expect((await waitMsg(chat, /поступила оплата/)).body.text).toContain(memo3.number);

    // Своё действие автору не приходит: отмена записки — его же действие, а согласование менеджером запрещено; проверяем сервис напрямую
    const { MemoNotifyService } = await import('../src/memos/memo-notify.service');
    const r3 = (await prisma.paymentMemo.findUniqueOrThrow({ where: { id: memo3.id } })).requestId!;
    expect(await app.get(MemoNotifyService).requestChanged(r3, 'approved', { id: m2.id, name: 'TESTOV Remind' })).toBe(0);
  });

  it('комментарии к договору: пишут все, кто видит договор; удаляет автор или администратор; запись в журнале', async () => {
    const del = (sess: S, u: string) => sess.agent.delete(u).set('x-csrf-token', sess.csrf);
    const id = await contract(`CM-${uniq()}`, '1000000', '0', undefined, m2);
    const c1 = await post(m2, `/api/contracts/${id}/comments`).send({ text: '  поставщик просил перенести на 15-е  ' });
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    expect(c1.body).toMatchObject({ text: 'поставщик просил перенести на 15-е', author: { id: m2.id }, canDelete: true });
    expect((await post(m2, `/api/contracts/${id}/comments`).send({ text: '   ' })).status).toBe(400);
    expect((await get(mgr, `/api/contracts/${id}/comments`)).status).toBe(404);          // чужой договор менеджеру не виден
    const v = await post(viewer, `/api/contracts/${id}/comments`).send({ text: 'счёт получен' });
    expect(v.status).toBe(201);
    const list = (await get(m2, `/api/contracts/${id}/comments`)).body.items;
    expect(list.map((x: any) => x.text)).toEqual(['счёт получен', 'поставщик просил перенести на 15-е']);
    expect(list[0].canDelete).toBe(false);
    expect((await del(m2, `/api/contracts/${id}/comments/${v.body.id}`)).status).toBe(403);   // чужой
    expect((await del(admin, `/api/contracts/${id}/comments/${v.body.id}`)).status).toBe(204); // администратор — можно
    expect((await del(m2, `/api/contracts/${id}/comments/${c1.body.id}`)).status).toBe(204);   // свой — можно
    expect((await get(m2, `/api/contracts/${id}/comments`)).body.items).toEqual([]);
    expect(await prisma.auditLog.count({ where: { entityId: id, action: { in: ['contract.comment_add', 'contract.comment_remove'] } } })).toBe(4);
    const hist = (await get(m2, `/api/contracts/${id}`)).body.history.map((h: any) => h.action);
    expect(hist).toEqual(expect.arrayContaining(['contract.comment_add', 'contract.comment_remove']));
  });

  it('выгрузка записок за период: Excel (строка на договор, итог), PDF одним файлом; поиск записки по номеру', async () => {
    const id = await contract(`EXP-${uniq()}`, '7000000', '0', undefined, m2);
    const memo = (await post(m2, '/api/memos').send({ contractId: id, option: 'rest' })).body;
    const d = (await prisma.paymentMemo.findUniqueOrThrow({ where: { id: memo.id } })).memoDate.toISOString().slice(0, 10);
    const bin = (r: any) => r.buffer(true).parse((res: any, cb: any) => { const ch: Buffer[] = []; res.on('data', (c: Buffer) => ch.push(c)); res.on('end', () => cb(null, Buffer.concat(ch))); });
    const x = await bin(get(m2, `/api/memos/export?from=${d}&to=${d}&format=xlsx`));
    expect(x.status).toBe(200);
    expect(x.headers['content-type']).toMatch(/spreadsheetml/);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.body);
    const ws = wb.worksheets[0]!;
    expect(ws.getRow(1).getCell(1).value).toBe('Записка');
    const rows: any[] = []; ws.eachRow((r, i) => { if (i > 1) rows.push(r.values); });
    expect(rows.some((r) => r.includes(memo.number) && r.includes(7000000))).toBe(true);
    expect(rows.some((r) => r.includes('Итого (действующие)'))).toBe(true);
    // менеджер видит только свои записки
    const other = await bin(get(mgr, `/api/memos/export?from=${d}&to=${d}&format=xlsx`));
    if (other.status === 200) { const wb2 = new ExcelJS.Workbook(); await wb2.xlsx.load(other.body); const vals: any[] = []; wb2.worksheets[0]!.eachRow((r) => vals.push(...(r.values as any[]))); expect(vals).not.toContain(memo.number); }
    const pdf = await bin(get(m2, `/api/memos/export?from=${d}&to=${d}&format=pdf`));
    expect(pdf.status).toBe(200);
    expect(pdf.body.subarray(0, 4).toString()).toBe('%PDF');
    expect((await get(m2, '/api/memos/export?from=2001-01-01&to=2001-01-31')).status).toBe(400);   // пусто
    expect((await get(m2, `/api/memos/export?from=${d}&to=2001-01-01`)).status).toBe(400);          // «с» позже «по»
    expect(await prisma.auditLog.count({ where: { action: 'export.memos', userId: m2.id } })).toBeGreaterThanOrEqual(2);

    const found = (await get(m2, `/api/memos?q=${encodeURIComponent(memo.number)}&limit=5`)).body.items;
    expect(found.map((m: any) => m.id)).toEqual([memo.id]);
    expect((await get(mgr, `/api/memos?q=${encodeURIComponent(memo.number)}&limit=5`)).body.items).toEqual([]);
  });
});

describe('электронное согласование записок: цепочка подписей и кнопки в Telegram', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const base = 880000 + Math.floor(Math.random() * 1000);
  const cAuthor = base, cHead = base + 1, cFin = base + 2;
  const sentTo = (c: number) => calls.filter((x) => x.method === 'sendMessage' && Number(x.body.chat_id) === c);
  const waitMsg = async (c: number, re: RegExp) => { for (let i = 0; i < 150; i++) { const m = sentTo(c).find((x) => re.test(x.body.text)); if (m) return m; await sleep(20); } throw new Error(`нет сообщения ${re} в чат ${c}: ${sentTo(c).map((x) => x.body.text).join(' | ')}`); };
  let bot: any, author: S & { id: string }, head: S & { id: string }, fin: S & { id: string };
  const press = (chat: number, data: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), callback_query: { id: 'a', from: { id: chat }, data, message: { message_id: 9, chat: { id: chat, type: 'private' } } } });
  const say = (chat: number, text: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, chat: { id: chat, type: 'private' }, from: { id: chat }, text } });
  const reqOf = async (memoId: string) => (await prisma.paymentRequest.findUniqueOrThrow({ where: { id: (await prisma.paymentMemo.findUniqueOrThrow({ where: { id: memoId } })).requestId! } }));

  beforeAll(async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    bot = app.get(DocBotService);
    author = await user(admin, `apr-a-${uniq()}@example.test`, { role: 'MANAGER' }, 'TESTOV Avtor');
    head = await user(admin, `apr-h-${uniq()}@example.test`, { role: 'MANAGER' }, 'TESTOV Nachalnik');
    fin = await user(admin, `apr-f-${uniq()}@example.test`, { role: 'FINANCE' }, 'TESTOV Findir');
    await put(author, '/api/memos/profile').send({ name: 'TESTOV Avtor', phone: '90 000 00 02', start: `AP${uniq().slice(0, 4).toUpperCase()}-1` });
    for (const [u, c] of [[author, cAuthor], [head, cHead], [fin, cFin]] as const) await prisma.telegramLink.create({ data: { telegramUserId: BigInt(c), chatId: BigInt(c), userId: u.id } });
  });
  afterAll(async () => { await prisma.appSetting.deleteMany({ where: { key: 'memoApproval' } }); });

  it('цепочка: шаги по порядку, чужой шаг и прямое согласование заявки запрещены; после последней подписи заявка согласована, автору — сообщение', async () => {
    const bad = await put(admin, '/api/memos/approval').send({ enabled: true, steps: [{ title: 'Начальник отдела', userId: null }] });
    expect(bad.status).toBe(400);   // сотрудник не выбран
    const s = await put(admin, '/api/memos/approval').send({ enabled: true, steps: [{ title: 'Начальник отдела', userId: head.id }, { title: 'Финансовый директор', userId: fin.id }] });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect((await put(author, '/api/memos/approval').send({ enabled: false, steps: [] })).status).toBe(403);

    const id = await contract(`APR-${uniq()}`, '8000000', '0', undefined, author);
    calls.length = 0;
    const memo = (await post(author, '/api/memos').send({ contractId: id, option: 'rest' })).body;
    const m1 = await waitMsg(cHead, /на согласование/);
    expect(m1.body.text).toContain(memo.number);
    expect(m1.body.text).toMatch(/Ваш шаг: Начальник отдела \(1 из 2\)/);
    expect(m1.body.text).toMatch(/8 000 000 UZS/);
    expect(m1.body.reply_markup.inline_keyboard.flat()).toEqual(expect.arrayContaining([expect.objectContaining({ callback_data: `apv:${memo.id}` }), expect.objectContaining({ callback_data: `apx:${memo.id}` })]));
    expect(sentTo(cFin).filter((x) => /на согласование/.test(x.body.text))).toHaveLength(0);   // второй шаг ещё не дошёл

    // заявку по записке с цепочкой нельзя согласовать напрямую; чужой шаг — нельзя
    const req = await reqOf(memo.id);
    expect((await post(fin, `/api/payment-requests/${req.id}/approve`)).status).toBe(409);
    expect((await post(fin, `/api/memos/${memo.id}/approve`)).status).toBe(403);
    // согласующий видит записку у себя, даже если договор не его
    const mine = (await get(head, '/api/memos')).body;
    expect(mine.waiting).toBe(1);
    expect(mine.items.find((x: any) => x.id === memo.id)).toMatchObject({ myTurn: true, approvals: [expect.objectContaining({ status: 'PENDING', approver: 'TESTOV Nachalnik' }), expect.objectContaining({ status: 'WAITING' })] });

    // шаг 1 — кнопкой в Telegram; записка уходит второму
    await press(cHead, `apv:${memo.id}`);
    expect((await waitMsg(cHead, /ваш шаг «Начальник отдела» согласован/)).body.text).toMatch(/следующему/);
    await waitMsg(cFin, /Ваш шаг: Финансовый директор \(2 из 2\)/);
    expect((await reqOf(memo.id)).status).toBe('REQUESTED');
    // после решения в записку уже нельзя добавить договор
    const id2 = await contract(`APR-${uniq()}`, '1000000', '0', undefined, author);
    const add = await post(author, '/api/memos').send({ contractId: id2, option: 'rest', appendTo: memo.id });
    expect(add.status).toBe(400);
    expect(add.body.message).toMatch(/на согласовании/);

    // шаг 2 — на сайте; заявка согласована, автору сообщение
    const ok = await post(fin, `/api/memos/${memo.id}/approve`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect((await reqOf(memo.id)).status).toBe('APPROVED');
    expect((await waitMsg(cAuthor, /согласована — можно оплачивать/)).body.text).toMatch(/TESTOV Findir \(Финансовый директор\)/);
    const view = (await get(author, '/api/memos')).body.items.find((x: any) => x.id === memo.id);
    expect(view.approvals.map((a: any) => [a.status, a.decidedBy])).toEqual([['APPROVED', 'TESTOV Nachalnik'], ['APPROVED', 'TESTOV Findir']]);
    expect(view.requestStatus).toBe('APPROVED');
    expect(await prisma.auditLog.count({ where: { action: 'memo.approve_step', entityId: memo.id } })).toBe(2);
    // на бланке — отметка «согласовано»
    const { MemosService: MS } = await import('../src/memos/memos.service');
    const pd = await (app.get(MS) as any).printData(memo.id);
    expect(pd.print.approvals.map((a: any) => a.title)).toEqual(['Начальник отдела', 'Финансовый директор']);
    expect(pd.print.approvals[0].text).toMatch(/^согласовано \d\d\.\d\d\.\d{4}/);
  });

  it('отклонение в Telegram: бот спрашивает причину, заявка отклонена, автору — причина', async () => {
    const id = await contract(`APR-${uniq()}`, '3000000', '0', undefined, author);
    calls.length = 0;
    const memo = (await post(author, '/api/memos').send({ contractId: id, option: 'rest' })).body;
    await waitMsg(cHead, /на согласование/);
    await press(cHead, `apx:${memo.id}`);
    await waitMsg(cHead, /Напишите причину/);
    await say(cHead, 'нет счёта-фактуры');
    await waitMsg(cHead, /отклонена/);
    const req = await reqOf(memo.id);
    expect(req).toMatchObject({ status: 'REJECTED', rejectReason: 'Начальник отдела: нет счёта-фактуры' });
    expect((await waitMsg(cAuthor, /отклонена/)).body.text).toMatch(/Причина: нет счёта-фактуры/);
    expect(sentTo(cFin).filter((x) => x.body.text.includes(memo.number))).toHaveLength(0);   // дальше по цепочке не ушла
    expect((await post(head, `/api/memos/${memo.id}/approve`)).status).toBe(400);
  });

  it('без цепочки: записку в Telegram получают все, кто согласует платежи; одна кнопка согласует заявки записки', async () => {
    await put(admin, '/api/memos/approval').send({ enabled: false, steps: [] });
    const id = await contract(`APR-${uniq()}`, '2000000', '0', undefined, author);
    calls.length = 0;
    const memo = (await post(author, '/api/memos').send({ contractId: id, option: 'rest' })).body;
    const m = await waitMsg(cFin, /нужно согласование/);
    expect(m.body.text).toContain(memo.number);
    expect(sentTo(cHead).filter((x) => x.body.text.includes(memo.number))).toHaveLength(0);   // у менеджера нет права согласовывать
    expect(sentTo(cAuthor).filter((x) => /нужно согласование/.test(x.body.text))).toHaveLength(0);
    await press(cFin, `apv:${memo.id}`);
    await waitMsg(cFin, /согласована/);
    expect((await reqOf(memo.id)).status).toBe('APPROVED');
    await waitMsg(cAuthor, /согласована — можно оплачивать/);
    // повторно — решение уже принято
    await press(cFin, `apv:${memo.id}`);
    await waitMsg(cFin, /решение уже принято/);
  });
});

describe('платёжка в боте, автосверка выписки, поставка, повторная загрузка договора', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const chat = 990000 + Math.floor(Math.random() * 1000);
  const sentTo = (c: number) => calls.filter((x) => x.method === 'sendMessage' && Number(x.body.chat_id) === c);
  const last = () => sentTo(chat).at(-1)!;
  let bot: any, fin: S & { id: string }, boss: S & { id: string };
  const press = (data: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), callback_query: { id: 'p', from: { id: chat }, data, message: { message_id: 9, chat: { id: chat, type: 'private' } } } });
  const say = (text: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, chat: { id: chat, type: 'private' }, from: { id: chat }, text } });
  const docxOf = (lines: string[]) => { const z = new JSZip(); z.file('word/document.xml', `<w:document><w:body>${lines.map((l) => `<w:p><w:r><w:t>${l}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`); return z.generateAsync({ type: 'nodebuffer' }); };
  const sendFile = async (buf: Buffer, name: string) => { const keep = docx; docx = buf; try { await bot.handle({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 2, chat: { id: chat, type: 'private' }, from: { id: chat }, document: { file_id: `F-${uniq()}`, file_name: name, file_size: buf.length } } }); } finally { docx = keep; } };
  /** Договор с согласованной (другим человеком) заявкой на сумму */
  const withRequest = async (inn: string, amount: string) => {
    const id = await contract(`PAY-${uniq()}`, '10000000', '0', inn, mgr);
    const r = await post(mgr, '/api/payment-requests').send({ contractId: id, amount, dueDate: new Date(Date.now() + 86400_000).toISOString().slice(0, 10) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await post(boss, `/api/payment-requests/${r.body.id}/approve`)).status).toBe(201);
    return { id, reqId: r.body.id as string };
  };

  beforeAll(async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    bot = app.get(DocBotService);
    fin = await user(admin, `po-fin-${uniq()}@example.test`, { role: 'FINANCE' }, 'TESTOV Buhgalter');
    boss = await user(admin, `po-boss-${uniq()}@example.test`, { role: 'FINANCE' }, 'TESTOV Direktor');
    await prisma.telegramLink.create({ data: { telegramUserId: BigInt(chat), chatId: BigInt(chat), userId: fin.id } });
  });

  it('разбор платёжного поручения: номер, дата, сумма, ИНН получателя (не наш), назначение', async () => {
    const { parsePaymentOrder, looksLikePaymentOrder } = await import('../src/payments/payment-order');
    const t = 'ПЛАТЕЖНОЕ ПОРУЧЕНИЕ № 157\nДата 30.12.2026\nПлательщик: TEST BUYER MCHJ\nИНН 300000009\nСчёт 20208000000000000001\n' +
      'Получатель: "TEST SUPPLIER" MCHJ\nИНН 300000123\nСчёт 20208000000000000002\nСумма: 2 301 600,00\nДва миллиона триста одна тысяча шестьсот сум 00 тийин\nНазначение платежа: оплата по договору №23/12 от 23.12.2026 100% предоплата';
    expect(looksLikePaymentOrder(t)).toBe(true);
    expect(looksLikePaymentOrder('ДОГОВОР ПОСТАВКИ № 5')).toBe(false);
    expect(parsePaymentOrder(t, '300000009')).toMatchObject({ docNo: '157', date: '2026-12-30', amount: '2301600.00', currency: 'UZS', recipientInn: '300000123', purpose: expect.stringMatching(/^оплата по договору №23\/12/) });
    expect(parsePaymentOrder("TO'LOV TOPSHIRIQNOMASI № 9\n31.12.2026\nOluvchi: TEST MCHJ STIR 300000124\nSumma 1 500 000.00")).toMatchObject({ docNo: '9', date: '2026-12-31', amount: '1500000.00', recipientInn: '300000124' });
  });

  it('платёжка в боте: находит согласованную заявку по ИНН и сумме, проводит оплату, закрывает заявку, прикладывает файл; второй раз — нельзя', async () => {
    const inn = `3${String(Date.now()).slice(-8)}`;
    const { id, reqId } = await withRequest(inn, '2301600');
    calls.length = 0;
    await say('/pay');
    expect(last().body.text).toMatch(/Пришлите платёжное поручение/);
    const po = await docxOf(['ПЛАТЕЖНОЕ ПОРУЧЕНИЕ № 158', 'Дата 30.12.2026', `Получатель: TEST SUPPLIER ИНН ${inn}`, 'Сумма: 2 301 600,00', 'Назначение платежа: предоплата']);
    await sendFile(po, 'pp158.docx');
    const offer = last();
    expect(offer.body.text).toMatch(/Платёжное поручение № 158 от 30\.12\.2026/);
    expect(offer.body.text).toMatch(/Нашёл согласованную заявку/);
    expect(offer.body.reply_markup.inline_keyboard.flat()).toEqual(expect.arrayContaining([expect.objectContaining({ callback_data: 'pot:0' })]));
    await press('pot:0');
    expect(last().body.text).toMatch(/Оплата проведена и подтверждена/);
    const req = await prisma.paymentRequest.findUniqueOrThrow({ where: { id: reqId } });
    expect(req.status).toBe('PAID');
    const pay = await prisma.payment.findUniqueOrThrow({ where: { id: req.paymentId! }, include: { documents: true } });
    expect(pay).toMatchObject({ status: 'APPROVED', contractId: id, bankDocument: 'п/п № 158' });
    expect(pay.paymentDate.toISOString().slice(0, 10)).toBe('2026-12-30');
    expect(pay.documents).toHaveLength(1);
    expect((await get(admin, `/api/contracts/${id}`)).body.debt).toBe('7698400.00');
    // та же платёжка ещё раз — «уже проведена» (нет заявки на сумму → договор; но ключ тот же)
    await sendFile(po, 'pp158.docx');
    if (/Отнести оплату на договор/.test(last().body.text)) { await press('pot:0'); expect(last().body.text).toMatch(/уже проведена/); }
  });

  it('платёжка без заявки: оплата на договор с долгом — ждёт второго подтверждения; неизвестный ИНН — объясняет', async () => {
    const inn = `3${String(Date.now() + 7).slice(-8)}`;
    const id = await contract(`PAY-${uniq()}`, '5000000', '0', inn, mgr);
    calls.length = 0;
    await sendFile(await docxOf(['ПЛАТЕЖНОЕ ПОРУЧЕНИЕ № 159', 'Дата 29.12.2026', `Получатель ИНН ${inn}`, 'Сумма: 1 000 000,00']), 'pp159.docx');
    expect(last().body.text).toMatch(/Заявки на эту сумму нет/);
    await press('pot:0');
    expect(last().body.text).toMatch(/Ждёт подтверждения в «Платежах» \(оплата без согласованной заявки\)/);
    expect((await prisma.payment.findFirstOrThrow({ where: { contractId: id } })).status).toBe('PENDING');
    await sendFile(await docxOf(['ПЛАТЕЖНОЕ ПОРУЧЕНИЕ № 160', 'Получатель ИНН 399999990', 'Сумма: 5 000,00']), 'pp160.docx');
    expect(last().body.text).toMatch(/Контрагента с таким ИНН нет/);
  });

  it('автосверка выписки: строка с ИНН и суммой согласованной заявки — «совпадает»; «Провести все совпавшие» — платёж датой выписки, заявка закрыта', async () => {
    const inn = `3${String(Date.now() + 13).slice(-8)}`;
    const { id, reqId } = await withRequest(inn, '750000');
    const sup = await prisma.contract.findUniqueOrThrow({ where: { id }, select: { supplierId: true } });
    const st = await prisma.bankStatement.create({ data: { filename: 'test.xlsx', sha256: uniq(), currency: 'UZS', uploadedById: fin.id } });
    await prisma.bankLine.createMany({ data: [
      { statementId: st.id, rowNumber: 1, fingerprint: `fp-${uniq()}`, date: new Date('2026-12-28'), amount: '750000', currency: 'UZS', inn, supplierId: sup.supplierId, docNo: '77', status: 'UNMATCHED' },
      { statementId: st.id, rowNumber: 2, fingerprint: `fp-${uniq()}`, date: new Date('2026-12-28'), amount: '123', currency: 'UZS', inn, supplierId: sup.supplierId, status: 'UNMATCHED' },
    ] });
    const v = (await get(fin, `/api/bank/statements/${st.id}`)).body;
    expect(v.matched).toBe(1);
    expect(v.lines.find((l: any) => l.rowNumber === 1).suggest).toMatchObject({ requestId: reqId });
    expect(v.lines.find((l: any) => l.rowNumber === 2).suggest).toBeNull();
    const r = await post(fin, `/api/bank/statements/${st.id}/post-matched`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ posted: 1, approved: 1, total: '750000.00', failed: [] });
    const req = await prisma.paymentRequest.findUniqueOrThrow({ where: { id: reqId } });
    expect(req.status).toBe('PAID');
    const p = await prisma.payment.findUniqueOrThrow({ where: { id: req.paymentId! } });
    expect(p.paymentDate.toISOString().slice(0, 10)).toBe('2026-12-28');
    expect(p.status).toBe('APPROVED');
    expect((await prisma.bankLine.findFirstOrThrow({ where: { statementId: st.id, rowNumber: 1 } })).status).toBe('CREATED');
    expect((await post(fin, `/api/bank/statements/${st.id}/post-matched`)).body.posted).toBe(0);   // повторно — нечего
  });

  it('поставка: оплачено давно, товар не отмечен — в напоминании и на дашборде; «Товар получен» в боте и на сайте', async () => {
    const { ReminderService } = await import('../src/memos/reminder.service');
    const id = await contract(`DLV-${uniq()}`, '4000000', '0', undefined, mgr);
    const old = new Date(Date.now() - 20 * 86400_000).toISOString().slice(0, 10);
    const p = await post(boss, '/api/payments').send({ contractId: id, paymentDate: old, amount: '1000000', kind: 'PAYMENT', submit: true, idempotencyKey: randomUUID() });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    if (p.body.status === 'DRAFT') await post(boss, `/api/payments/${p.body.id}/submit`);
    expect((await post(admin, `/api/payments/${p.body.id}/approve`).send({})).status).toBe(201);
    const r = await app.get(ReminderService).build(mgr.id);
    expect(r.undelivered).toEqual(expect.arrayContaining([expect.objectContaining({ contractId: id, paid: '1000000.00', days: 20 })]));
    expect(app.get(ReminderService).text('TESTOV', r)).toMatch(/Оплачено, но товар не получен/);
    expect((await get(admin, '/api/dashboard')).body.undelivered.map((x: any) => x.contractId)).toContain(id);
    const card = (await get(mgr, `/api/contracts/${id}`)).body;
    expect(card.delivery).toMatchObject({ deliveredAt: null, firstPaidAt: old });
    // на сайте
    const d = await post(mgr, `/api/contracts/${id}/delivery`).send({ delivered: true, note: 'накладная 12' });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    expect((await get(mgr, `/api/contracts/${id}`)).body.delivery).toMatchObject({ note: 'накладная 12', by: 'Адилов Юсуф' });
    expect((await app.get(ReminderService).build(mgr.id)).undelivered.map((x) => x.contractId)).not.toContain(id);
    expect((await post(viewer, `/api/contracts/${id}/delivery`).send({ delivered: false })).status).toBe(403);
    await post(mgr, `/api/contracts/${id}/delivery`).send({ delivered: false });
    // кнопкой в боте (пользователь видит договор)
    calls.length = 0;
    await press(`dlv:${id}`);
    expect(last().body.text).toMatch(/товар по .* получен/);
    expect((await prisma.contract.findUniqueOrThrow({ where: { id } })).deliveredAt).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { action: 'contract.delivery', entityId: id } })).toBe(3);
  });

  it('повторная загрузка: тот же файл → предупреждение и 409 без подтверждения; с подтверждением — отдельный договор', async () => {
    const n = `DUP-${uniq()}`;
    const file = await contractDocx(n, '399000555');
    const r1 = await post(mgr, '/api/memos/read-file').field('mode', 'upload').attach('file', file, 'dup.docx');
    expect(r1.body.duplicate).toBeNull();
    const c1 = await post(mgr, '/api/memos/attach-file').send({ token: r1.body.token, create: true });
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    const r2 = await post(mgr, '/api/memos/read-file').field('mode', 'upload').attach('file', file, 'dup-again.docx');
    expect(r2.body.duplicate).toMatchObject({ id: c1.body.contract.id, reason: 'file', visible: true });
    const c2 = await post(mgr, '/api/memos/attach-file').send({ token: r2.body.token, create: true });
    expect(c2.status).toBe(409);
    expect(c2.body).toMatchObject({ code: 'DUPLICATE_CONTRACT', message: expect.stringMatching(/Этот же файл уже загружен/) });
    const c3 = await post(mgr, '/api/memos/attach-file').send({ token: r2.body.token, create: true, confirmDuplicate: true });   // токен не сгорел
    expect(c3.status, JSON.stringify(c3.body)).toBe(201);
    expect(c3.body.contract.id).not.toBe(c1.body.contract.id);
  });
});

describe('тревоги о проблемах системы — администраторам в бот документов', () => {
  it('админ с подключённым Telegram получает тревогу; чат, уже получивший её другим ботом, — нет; менеджер — нет; выключатель botAlerts', async () => {
    const { NotificationsService, DEFAULT_SETTINGS } = await import('../src/notifications/notifications.service');
    const svc = app.get(NotificationsService);
    const a = 995000 + Math.floor(Math.random() * 1000), m = a + 1;
    const adm = await user(admin, `alert-adm-${uniq()}@example.test`, { role: 'ADMIN' });
    await prisma.telegramLink.createMany({ data: [{ telegramUserId: BigInt(a), chatId: BigInt(a), userId: adm.id }, { telegramUserId: BigInt(m), chatId: BigInt(m), userId: mgr.id }] });
    const to = (c: number) => calls.filter((x) => x.method === 'sendMessage' && Number(x.body.chat_id) === c);
    calls.length = 0;
    const r = await svc.deliverAlert({ ...DEFAULT_SETTINGS, enabled: false }, 'тест', '🛠 тест: копия не ушла в Google Drive');
    expect(r.sent).toBeGreaterThanOrEqual(1);
    expect(to(a).map((x) => x.body.text)).toEqual(['🛠 тест: копия не ушла в Google Drive']);
    expect(to(m)).toHaveLength(0);
    calls.length = 0;
    await svc.deliverAlert({ ...DEFAULT_SETTINGS, enabled: false, telegramChatIds: [String(a)] }, 'тест', 'повтор');
    expect(to(a)).toHaveLength(0);
    await svc.deliverAlert({ ...DEFAULT_SETTINGS, enabled: false, botAlerts: false }, 'тест', 'выключено');
    expect(to(a)).toHaveLength(0);
    await prisma.telegramLink.deleteMany({ where: { telegramUserId: { in: [BigInt(a), BigInt(m)] } } });
  });
});

describe('фото через ИИ, накладная — «Товар получен», акт сверки в Telegram, проекты и заказы', () => {
  const chat = 997000 + Math.floor(Math.random() * 1000);
  const sentTo = () => calls.filter((x) => x.method === 'sendMessage' && Number(x.body.chat_id) === chat);
  const last = () => sentTo().at(-1)!;
  let bot: any;
  const press = (data: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), callback_query: { id: 'p', from: { id: chat }, data, message: { message_id: 9, chat: { id: chat, type: 'private' } } } });
  const say = (text: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, chat: { id: chat, type: 'private' }, from: { id: chat }, text } });
  const docxOf = (lines: string[]) => { const z = new JSZip(); z.file('word/document.xml', `<w:document><w:body>${lines.map((l) => `<w:p><w:r><w:t>${l}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`); return z.generateAsync({ type: 'nodebuffer' }); };
  const sendFile = async (buf: Buffer, name: string) => { const keep = docx; docx = buf; try { await bot.handle({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 2, chat: { id: chat, type: 'private' }, from: { id: chat }, document: { file_id: `F-${uniq()}`, file_name: name, file_size: buf.length } } }); } finally { docx = keep; } };
  const sendPhoto = async () => { const keep = docx; docx = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]); try { await bot.handle({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 3, chat: { id: chat, type: 'private' }, from: { id: chat }, photo: [{ file_id: `P-${uniq()}`, file_size: 204, width: 800, height: 600 }] } }); } finally { docx = keep; } };
  const withAi = async (reply: unknown, fn: () => Promise<void>) => {
    const keep = { k: process.env.ANTHROPIC_API_KEY, b: process.env.ANTHROPIC_BASE_URL };
    process.env.ANTHROPIC_API_KEY = 'test-key'; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${tgPort}`; aiReply = reply;
    try { await fn(); } finally {
      if (keep.k === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep.k;
      if (keep.b === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = keep.b;
    }
  };

  beforeAll(async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    bot = app.get(DocBotService);
    await prisma.telegramLink.deleteMany({ where: { userId: mgr.id } });
    await prisma.telegramLink.create({ data: { telegramUserId: BigInt(chat), chatId: BigInt(chat), userId: mgr.id } });
  });
  afterAll(async () => { await prisma.telegramLink.deleteMany({ where: { telegramUserId: BigInt(chat) } }); });

  it('разбор накладной: номер, дата, поставщик (не наш ИНН), договор, сумма; договор с «счёт-фактурой» в условиях — не накладная', async () => {
    const { parseInvoice, looksLikeInvoice } = await import('../src/payments/invoice');
    const t = 'СЧЁТ-ФАКТУРА № 48 от 29.12.2026\nк договору № 23/12 от 23.12.2026\nПоставщик: "TEST SUPPLIER" MCHJ\nИНН 300000123\nПокупатель: TEST BUYER MCHJ\nИНН 300000009\n1 Тепловая пушка шт 2 450 000,00 900 000,00\nВсего к оплате: 1 008 000,00';
    expect(looksLikeInvoice(t)).toBe(true);
    expect(looksLikeInvoice('ДОГОВОР ПОСТАВКИ № 5\nот 01.12.2026\nОплата в течение 5 дней после получения счёт-фактуры')).toBe(false);
    expect(parseInvoice(t, '300000009')).toMatchObject({ docNo: '48', date: '2026-12-29', contractNumber: '23/12', contractDate: '2026-12-23', supplierInn: '300000123', amount: '1008000.00', currency: 'UZS' });
    expect(parseInvoice('YUK XATI № 7\n30.12.2026\nShartnoma № 596 sana 30.12.2026\nSotuvchi: TEST MCHJ STIR 300000124\nJami: 2 000 000.00', null)).toMatchObject({ docNo: '7', date: '2026-12-30', contractNumber: '596', supplierInn: '300000124', amount: '2000000.00' });
  });

  it('накладная в бот (/nakl): находит договор по номеру, «Товар получен» датой накладной, накладная — в документах договора', async () => {
    const inn = `3${String(Date.now()).slice(-8)}`, no = `NK-${uniq()}`;
    const id = await contract(no, '3000000', '0', inn, mgr);
    await contract(`NK-OTHER-${uniq()}`, '1000000', '0', inn, mgr);
    calls.length = 0;
    await say('/nakl');
    expect(last().body.text).toMatch(/Пришлите накладную/);
    await sendFile(await docxOf(['НАКЛАДНАЯ № 91 от 28.12.2026', `к договору № ${no} от 19.11.2026`, `Поставщик: TEST ИНН ${inn}`, 'Итого: 3 000 000,00']), 'nakl.docx');
    expect(last().body.text).toMatch(/🚚 Накладная № 91 от 28\.12\.2026/);
    expect(last().body.text).toMatch(/Нашёл договор из накладной/);
    expect(last().body.reply_markup.inline_keyboard[0][0]).toMatchObject({ callback_data: 'nkl:0', text: expect.stringContaining(no) });
    await press('nkl:0');
    expect(last().body.text).toMatch(new RegExp(`📦 Товар получен: №${no} .* — 28\\.12\\.2026\\. Накладная № 91 от 28\\.12\\.2026 на 3 000 000 UZS\\. Накладная приложена к договору`));
    const c = await prisma.contract.findUniqueOrThrow({ where: { id } });
    expect(c.deliveredAt?.toISOString().slice(0, 10)).toBe('2026-12-28');
    expect(await prisma.contractDocument.count({ where: { contractId: id, filename: 'nakl.docx' } })).toBe(1);
    // накладная без команды — по заголовку
    calls.length = 0;
    await sendFile(await docxOf(['ТОВАРНО-ТРАНСПОРТНАЯ НАКЛАДНАЯ № 92', '30.12.2026', `Грузоотправитель ИНН ${inn}`]), 'ttn.docx');
    expect(last().body.text).toMatch(/По какому договору поставка\?/);
    expect(last().body.text).toMatch(/Дата в накладной не найдена|🚚 Накладная № 92 от 30\.12\.2026/);
  });

  it('фото: ИИ определяет платёжку и накладную; без ключа — честное объяснение', async () => {
    const inn = `3${String(Date.now() + 3).slice(-8)}`, no = `PH-${uniq()}`;
    const id = await contract(no, '2000000', '0', inn, mgr);
    calls.length = 0;
    await say('/nakl');
    await sendPhoto();
    expect(last().body.text).toMatch(/на сервере не задан ключ ANTHROPIC_API_KEY/);
    await withAi({ docType: 'invoice', docNo: '5', date: '2026-12-27', amount: '2000000', currency: 'UZS', counterpartyInn: inn, counterpartyName: 'TEST', contractNumber: no, contractDate: null, purpose: null }, async () => {
      calls.length = 0;
      await sendPhoto();   // без команды: ИИ сам понял, что это накладная
      expect(calls.some((c) => c.method === 'claude' && JSON.stringify(c.body).includes('"type":"image"'))).toBe(true);
      expect(last().body.text).toMatch(/🚚 Накладная № 5 от 27\.12\.2026 \(прочитано с фото\)/);
      await press('nkl:0');
    });
    expect((await prisma.contract.findUniqueOrThrow({ where: { id } })).deliveredAt?.toISOString().slice(0, 10)).toBe('2026-12-27');
    await withAi({ docType: 'payment_order', docNo: '77', date: '2026-12-30', amount: '500 000,00', currency: 'UZS', counterpartyInn: inn, counterpartyName: 'TEST', contractNumber: null, contractDate: null, purpose: 'оплата' }, async () => {
      calls.length = 0;
      await sendPhoto();
      expect(last().body.text).toMatch(/💳 Платёжное поручение № 77 от 30\.12\.2026 \(прочитано с фото — проверьте сумму\)/);
      expect(last().body.text).toMatch(/500 000 UZS/);
    });
    await say('/cancel');
  });

  it('на сайте «По накладной»: дата поставки из накладной, файл в документах; накладная другого поставщика — отказ', async () => {
    const inn = `3${String(Date.now() + 5).slice(-8)}`;
    const id = await contract(`WEB-NK-${uniq()}`, '1000000', '0', inn, mgr);
    const r = await post(mgr, `/api/contracts/${id}/delivery/invoice`).attach('file', await docxOf(['СЧЕТ-ФАКТУРА № 12 от 26.12.2026', `Продавец ИНН ${inn}`, 'Всего к оплате 1 000 000,00']), 'sf12.docx');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ date: '2026-12-26', note: 'Накладная № 12 от 26.12.2026 на 1 000 000 UZS', warning: null });
    expect((await get(mgr, `/api/contracts/${id}`)).body.delivery).toMatchObject({ note: 'Накладная № 12 от 26.12.2026 на 1 000 000 UZS' });
    expect(await prisma.contractDocument.count({ where: { contractId: id, filename: 'sf12.docx' } })).toBe(1);
    const bad = await post(mgr, `/api/contracts/${id}/delivery/invoice`).attach('file', await docxOf(['НАКЛАДНАЯ № 13 от 26.12.2026', 'Поставщик ИНН 399999991']), 'n13.docx');
    expect(bad.status).toBe(400);
    expect(bad.body.message).toMatch(/Накладная другого поставщика \(ИНН 399999991\)/);
    expect((await post(viewer, `/api/contracts/${id}/delivery/invoice`).attach('file', Buffer.from('x'), 'a.docx')).status).toBe(403);
  });

  it('акт сверки в Telegram: /akt поставщик — PDF с итогами; несколько поставщиков — кнопки', async () => {
    const tag = uniq().toUpperCase(), inn = `3${String(Date.now() + 9).slice(-8)}`;
    const sup = await post(admin, '/api/suppliers').send({ name: `ООО "AKT ${tag}"`, taxId: inn });
    const c = await post(mgr, '/api/contracts').send({ supplierId: sup.body.id, number: `AKT-${tag}`, amount: '5000000', currency: 'UZS', openingPaid: '1500000' });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    calls.length = 0;
    await say(`/akt AKT ${tag}`);
    const doc = calls.find((x) => x.method === 'sendDocument');
    expect(doc?.body).toMatchObject({ multipart: true, hasPdf: true });
    expect(await prisma.auditLog.count({ where: { action: 'export.report', entityId: 'supplier-statement', userId: mgr.id } })).toBeGreaterThan(0);
    await post(admin, '/api/suppliers').send({ name: `ООО "AKT ${tag} TWO"` }).then((s) => post(mgr, '/api/contracts').send({ supplierId: s.body.id, number: `AKT2-${tag}`, amount: '100', currency: 'UZS', openingPaid: '0' }));
    calls.length = 0;
    await say(`/akt AKT ${tag}`);
    expect(last().body.text).toMatch(/Нашёл несколько поставщиков/);
    const btn = last().body.reply_markup.inline_keyboard.flat().find((b: any) => b.text.endsWith(`AKT ${tag}"`));
    calls.length = 0;
    await press(btn.callback_data);
    expect(calls.some((x) => x.method === 'sendDocument')).toBe(true);
    calls.length = 0;
    await say('/akt');
    expect(last().body.text).toMatch(/Акт сверки — с кем\?/);
    await say('NOSUCH-SUPPLIER-XYZ');
    expect(last().body.text).toMatch(/Поставщик «NOSUCH-SUPPLIER-XYZ» не найден/);
  });

  it('проекты и заказы: поиск по номеру заказа — договоры, поставщики, закуплено и оплачено; менеджер видит только свои договоры', async () => {
    const order = `9${String(Date.now()).slice(-7)}`;
    const mk = async (who: S, name: string, amount: string, paid: string) => {
      const s = await post(admin, '/api/suppliers').send({ name });
      const r = await post(who, '/api/contracts').send({ supplierId: s.body.id, number: `PRJ-${uniq()}`, contractDate: '2026-12-01', project: ` ${order} `, amount, currency: 'UZS', openingPaid: paid, goods: 'Кабель' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.id as string;
    };
    await mk(mgr, `ООО "PRJ A ${order}"`, '1000000', '400000');
    await mk(mgr, `ООО "PRJ B ${order}"`, '2000000', '2000000');
    await mk(admin, `ООО "PRJ C ${order}"`, '500000', '0');
    const list = (await get(admin, `/api/projects?q=${order}`)).body;
    expect(list.items[0]).toMatchObject({ name: order, contracts: 3, suppliers: 3, totals: [{ currency: 'UZS', amount: '3500000.00', paid: '2400000.00', debt: '1100000.00', contracts: 3 }] });
    const d = (await get(admin, `/api/projects/detail?name=${order.toLowerCase()}`)).body;
    expect(d).toMatchObject({ name: order, contractsCount: 3, totals: [{ paid: '2400000.00' }] });
    expect(d.suppliers).toHaveLength(3);
    expect(d.contracts[0]).toMatchObject({ goods: 'Кабель', date: '2026-12-01' });
    // менеджер — только свои 2 договора
    const mine = (await get(mgr, `/api/projects/detail?name=${order}`)).body;
    expect(mine).toMatchObject({ contractsCount: 2, totals: [{ amount: '3000000.00', paid: '2400000.00', debt: '600000.00' }] });
    expect((await get(mgr, '/api/projects/detail?name=NO-SUCH-PROJECT')).status).toBe(404);
  });
});

describe('история цен по товару и вход с кодом (Telegram / почта)', () => {
  const chat = 998000 + Math.floor(Math.random() * 1000);
  const sentTo = (c: number) => calls.filter((x) => x.method === 'sendMessage' && Number(x.body.chat_id) === c);
  let bot: any;
  const say = (text: string) => bot.handle({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, chat: { id: chat, type: 'private' }, from: { id: chat }, text } });
  const docxOf = (lines: string[]) => { const z = new JSZip(); z.file('word/document.xml', `<w:document><w:body>${lines.map((l) => `<w:p><w:r><w:t>${l}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`); return z.generateAsync({ type: 'nodebuffer' }); };
  beforeAll(async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    bot = app.get(DocBotService);
    await prisma.telegramLink.deleteMany({ where: { userId: mgr.id } });
    await prisma.telegramLink.create({ data: { telegramUserId: BigInt(chat), chatId: BigInt(chat), userId: mgr.id } });
  });
  afterAll(async () => { await prisma.telegramLink.deleteMany({ where: { telegramUserId: BigInt(chat) } }); });

  it('разбор таблицы товаров: разряды через пробел, перенос названия, ячейки DOCX по строкам; раздел «1. Предмет договора» — не товар', async () => {
    const { parseItems, itemKey } = await import('../src/memos/items-extract');
    expect(parseItems('1. ПРЕДМЕТ ДОГОВОРА\n1.1 Поставщик обязуется\n1 Тепловая пушка ТВ-3М, 230 В, 3\nреж. вентилятор, 1500/3000 Вт шт 2 450 000,00 900 000,00 12 108 000,00 1 008 000,00\n2 Удлинитель 50 м шт 10 85 000,00 850 000,00\nИтого 1 750 000,00'))
      .toEqual([{ name: 'Тепловая пушка ТВ-3М, 230 В, 3 реж. вентилятор, 1500/3000 Вт', unit: 'шт', qty: '2', price: '450000.00', amount: '900000.00' }, { name: 'Удлинитель 50 м', unit: 'шт', qty: '10', price: '85000.00', amount: '850000.00' }]);
    expect(parseItems('№\nНаименование\nЕд.\nКол-во\nЦена\nСумма\n1\nКабель ВВГ 3x2,5\nм\n1 000\n12 500,00\n12 500 000,00\n2\nАвтомат 16А\nшт\n2\n45 000,00\n90 000,00\nИтого'))
      .toMatchObject([{ name: 'Кабель ВВГ 3x2,5', unit: 'м', qty: '1000', price: '12500.00' }, { name: 'Автомат 16А', qty: '2', price: '45000.00' }]);
    expect(parseItems('ДОГОВОР № 5\n1. Предмет договора\nПоставщик обязуется поставить товар')).toEqual([]);
    expect(itemKey('Кабель  «ВВГ» 3x2,5.')).toBe(itemKey('кабель ВВГ 3х2.5'));
  });

  it('цены: товары из файла договора; вторая покупка дороже — ▲ к прошлой, «дешевле было»; поиск; ручное добавление; /price в боте', async () => {
    const tag = uniq(), item = `Кабель ВВГ ${tag} 3х2,5`;
    const mk = async (name: string, date: string, price: string) => {
      const s = await post(admin, '/api/suppliers').send({ name });
      const c = await post(mgr, '/api/contracts').send({ supplierId: s.body.id, number: `PR-${uniq()}`, contractDate: date, amount: '50000000', currency: 'UZS', openingPaid: '0' });
      const file = await docxOf(['СПЕЦИФИКАЦИЯ', '№ Наименование Ед Кол Цена Сумма', `1 ${item} м 1 000 ${price} ${(Number(price.replace(/\s/g, '').replace(',', '.')) * 1000).toLocaleString('ru-RU').replace(/\u00a0/g, ' ')},00`, 'ИТОГО']);
      const r = await post(mgr, '/api/memos/read-file').field('mode', 'upload').attach('file', file, 'spec.docx');
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect((await post(mgr, '/api/memos/attach-file').send({ token: r.body.token, contractId: c.body.id })).status).toBe(201);
      return c.body.id as string;
    };
    const a = await mk(`ООО "CABLE A ${tag}"`, '2026-10-01', '12 000,00');
    const b = await mk(`ООО "CABLE B ${tag}"`, '2026-12-01', '13 200,00');
    const items = (await get(mgr, `/api/contracts/${b}/items`)).body.items;
    expect(items).toEqual([expect.objectContaining({ name: item, unit: 'м', qty: '1000', price: '13200.00', source: 'file', purchases: 2,
      prev: expect.objectContaining({ price: '12000.00', supplier: `ООО "CABLE A ${tag}"`, change: 10 }), best: expect.objectContaining({ price: '12000.00' }) })]);
    expect((await get(mgr, `/api/contracts/${a}/items`)).body.items[0].prev).toBeNull();
    const list = (await get(mgr, `/api/prices?q=${encodeURIComponent(`кабель ${tag}`)}`)).body;
    expect(list.items[0]).toMatchObject({ name: item, purchases: 2, suppliers: 2, last: { price: '13200.00' }, min: { price: '12000.00' }, change: 10 });
    const d = (await get(mgr, `/api/prices/item?key=${encodeURIComponent(items[0].key)}`)).body;
    expect(d.rows.map((r: any) => [r.price, r.change])).toEqual([['13200.00', 10], ['12000.00', null]]);
    expect(d.suppliers.map((s: any) => s.lastPrice)).toEqual(['12000.00', '13200.00']);
    // повторная загрузка того же файла не дублирует товары
    expect(await prisma.contractItem.count({ where: { contractId: b } })).toBe(1);
    // вручную
    const add = await post(mgr, `/api/contracts/${a}/items`).send({ name: `Автомат ${tag} 16А`, unit: 'шт', qty: '4', price: '45 000' });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect((await get(mgr, `/api/contracts/${a}/items`)).body.items[1]).toMatchObject({ price: '45000.00', amount: '180000.00', source: 'manual' });
    expect((await post(viewer, `/api/contracts/${a}/items`).send({ name: 'x', price: '1' })).status).toBe(403);
    expect((await s_del(mgr, `/api/contracts/${a}/items/${add.body.id}`)).status).toBe(204);
    // бот
    calls.length = 0;
    await say(`/price кабель ${tag}`);
    const t = sentTo(chat).at(-1)!.body.text;
    expect(t).toContain(`🏷 Цены: «кабель ${tag}»`);
    expect(t).toMatch(new RegExp(`последняя: 13 200 UZS — ООО "CABLE B ${tag}", 01\\.12\\.2026 \\(▲ \\+10% к прошлой\\)`));
    expect(t).toMatch(/мин\.: 12 000 — ООО "CABLE A/);
  });

  it('товары из уже загруженных файлов договоров — один раз после обновления', async () => {
    const { PricesService } = await import('../src/prices/prices.service');
    const { writeFile, mkdtemp } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const id = await contract(`BF-${uniq()}`, '1000000', '0', undefined, mgr);
    const path = join(await mkdtemp(join(tmpdir(), 'pf-bf-')), 'old.docx');
    await writeFile(path, await docxOf(['СПЕЦИФИКАЦИЯ', '1 Болт М12 шт 100 1 500,00 150 000,00', 'ИТОГО 150 000,00']));
    await prisma.contractDocument.create({ data: { contractId: id, filename: 'old.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 1, sha256: uniq(), path, uploadedById: mgr.id } });
    await prisma.appSetting.deleteMany({ where: { key: 'itemsBackfill' } });
    const r = await app.get(PricesService).backfill();
    expect(r.items).toBeGreaterThanOrEqual(1);
    expect(await prisma.contractItem.findMany({ where: { contractId: id }, select: { name: true, price: true, qty: true } })).toEqual([{ name: 'Болт М12', price: expect.anything(), qty: expect.anything() }]);
    expect((await app.get(PricesService).backfill()).items).toBe(0);   // второй раз — уже сделано
  });

  it('вход с кодом в Telegram: пароль → код → сессия; неверный код — попытки; «запомнить устройство» — без кода; обязателен для роли', async () => {
    const email = `tf-${uniq()}@example.test`;
    const u = await user(admin, email, { role: 'FINANCE' });
    const tchat = chat + 1;
    await prisma.telegramLink.create({ data: { telegramUserId: BigInt(tchat), chatId: BigInt(tchat), userId: u.id } });
    expect((await put(u, '/api/auth/two-factor').send({ mode: 'email' })).status).toBe(400);   // почта не настроена
    expect((await put(u, '/api/auth/two-factor').send({ mode: 'telegram' })).status).toBe(200);
    const codeFrom = () => /(\d{6})/.exec(sentTo(tchat).at(-1)!.body.text)![1]!;
    calls.length = 0;
    const agent = request.agent(app.getHttpServer());
    const r1 = await agent.post('/api/auth/login').send({ email, password: PW + '2' });
    expect(r1.status).toBe(200);
    expect(r1.body.user).toBeUndefined();
    expect(r1.body.twoFactor).toMatchObject({ channel: 'telegram', hint: 'Telegram (бот документов)' });
    expect(sentTo(tchat).at(-1)!.body.text).toMatch(/🔐 Код для входа на сайт Procurement Finance: \d{6}/);
    expect((await agent.get('/api/auth/me')).status).toBe(401);   // сессии ещё нет
    const code = codeFrom();
    const wrong = await agent.post('/api/auth/login/code').send({ challengeId: r1.body.twoFactor.id, code: code === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.message).toMatch(/Неверный код \(осталось попыток: 4\)/);
    const ok = await agent.post('/api/auth/login/code').send({ challengeId: r1.body.twoFactor.id, code, remember: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.user.email).toBe(email);
    expect((await agent.get('/api/auth/me')).status).toBe(200);
    expect(ok.headers['set-cookie'].join(';')).toMatch(/pf_trusted=/);
    expect((await agent.post('/api/auth/login/code').send({ challengeId: r1.body.twoFactor.id, code })).status).toBe(401);   // код одноразовый
    // то же устройство (cookie) — без кода
    const r2 = await agent.post('/api/auth/login').send({ email, password: PW + '2' });
    expect(r2.body.user?.email).toBe(email);
    // новое устройство — снова код; «отправить ещё раз» — новый код
    calls.length = 0;
    const other = request.agent(app.getHttpServer());
    const r3 = await other.post('/api/auth/login').send({ email, password: PW + '2' });
    const first = codeFrom();
    const again = await other.post('/api/auth/login/resend').send({ challengeId: r3.body.twoFactor.id });
    expect(again.status).toBe(200);
    expect(sentTo(tchat)).toHaveLength(2);
    if (codeFrom() !== first) expect((await other.post('/api/auth/login/code').send({ challengeId: r3.body.twoFactor.id, code: first })).status).toBe(401);
    expect((await other.post('/api/auth/login/code').send({ challengeId: r3.body.twoFactor.id, code: codeFrom() })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { userId: u.id, action: { in: ['auth.2fa_sent', 'auth.2fa_failed'] } } })).toBeGreaterThanOrEqual(3);

    // Обязателен для роли: выключить нельзя; без Telegram и почты — вход без кода (с записью в журнал)
    const pol = await put(admin, '/api/auth/two-factor/policy').send({ required: ['VIEWER'] });
    expect(pol.status).toBe(200);
    expect((await put(u, '/api/auth/two-factor/policy').send({ required: [] })).status).toBe(403);
    const vEmail = `tf-v-${uniq()}@example.test`;
    const v = await user(admin, vEmail, { role: 'VIEWER' });
    expect((await get(v, '/api/auth/two-factor')).body).toMatchObject({ mode: 'off', required: true, channels: { telegram: false, email: false } });
    expect((await put(v, '/api/auth/two-factor').send({ mode: 'off' })).status).toBe(400);
    expect((await login(vEmail, PW + '2')).body.user?.email).toBe(vEmail);
    expect(await prisma.auditLog.count({ where: { userId: v.id, action: 'auth.2fa_unavailable' } })).toBeGreaterThan(0);
    // почта настроена — код на почту
    const { testOutbox } = await import('../src/notifications/channels');
    const keep = { h: process.env.SMTP_HOST, f: process.env.SMTP_FROM };
    process.env.SMTP_HOST = 'test:json'; process.env.SMTP_FROM = 'pf@example.test';
    try {
      testOutbox.length = 0;
      const e1 = await request.agent(app.getHttpServer()).post('/api/auth/login').send({ email: vEmail, password: PW + '2' });
      expect(e1.body.twoFactor).toMatchObject({ channel: 'email', hint: `${vEmail.slice(0, 2)}***@example.test` });
      expect(testOutbox.at(-1)).toMatchObject({ to: vEmail, subject: expect.stringMatching(/^Код для входа: \d{6}$/) });
    } finally {
      if (keep.h === undefined) delete process.env.SMTP_HOST; else process.env.SMTP_HOST = keep.h;
      if (keep.f === undefined) delete process.env.SMTP_FROM; else process.env.SMTP_FROM = keep.f;
      await put(admin, '/api/auth/two-factor/policy').send({ required: [] });
    }
    expect((await s_del(u, '/api/auth/two-factor/devices')).status).toBe(204);
  });
});

describe('подсказки для новых пользователей', () => {
  it('показываются при первом входе один раз; «пропустить» запоминается на сервере; администратор может выключить для всех', async () => {
    const u = await user(admin, `tour-${uniq()}@e2e.local`, { role: 'MANAGER' });
    expect((await get(u, '/api/auth/tour')).body).toMatchObject({ show: true, seenAt: null });
    expect((await post(u, '/api/auth/tour/done')).status).toBe(204);
    const after = (await get(u, '/api/auth/tour')).body;
    expect(after.show).toBe(false); expect(after.seenAt).toBeTruthy();
    expect((await post(u, '/api/auth/tour/done')).status).toBe(204);                       // повторно — без ошибки, дата не меняется
    expect((await get(u, '/api/auth/tour')).body.seenAt).toBe(after.seenAt);

    expect((await put(u, '/api/auth/tour/settings').send({ enabled: false })).status).toBe(403); // выключать может только администратор
    expect((await put(admin, '/api/auth/tour/settings').send({ enabled: false })).body).toEqual({ enabled: false });
    try {
      const fresh = await user(admin, `tour-${uniq()}@e2e.local`, { role: 'MANAGER' });
      expect((await get(fresh, '/api/auth/tour')).body.show).toBe(false);
      expect(await prisma.auditLog.count({ where: { action: 'settings.onboarding_tour' } })).toBeGreaterThan(0);
    } finally {
      await put(admin, '/api/auth/tour/settings').send({ enabled: true });
    }
    expect((await get(admin, '/api/auth/tour/settings')).body).toEqual({ enabled: true });
  });
});

describe('push-уведомления и колокольчик', () => {
  const b64u = (b: Buffer) => b.toString('base64url');
  const subOf = (endpoint: string) => { const e = createECDH('prime256v1'); e.generateKeys(); return { endpoint, keys: { p256dh: b64u(e.getPublicKey()), auth: b64u(randomBytes(16)) } }; };

  it('подписка устройства; уведомление бота уходит push и в колокольчик (без Telegram); ссылка — страница сайта; прочитано; «версия данных» меняется', async () => {
    const sent: { endpoint: string; payload: any }[] = [];
    const spy = vi.spyOn(webpush, 'sendNotification').mockImplementation((async (s: { endpoint: string }, payload: string) => { sent.push({ endpoint: s.endpoint, payload: JSON.parse(payload) }); return { statusCode: 201, body: '', headers: {} }; }) as never);
    try {
      const u = await user(admin, `push-${uniq()}@e2e.local`, { role: 'MANAGER' });
      const k = (await get(u, '/api/push/key')).body;
      expect(k.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/); expect(k.devices).toBe(0);
      expect((await get(admin, '/api/push/key')).body.publicKey).toBe(k.publicKey);   // одна пара ключей на сервер

      const sub = subOf(`https://push.example.test/${uniq()}`);
      expect((await post(u, '/api/push/subscribe').send({ subscription: sub, userAgent: 'Android' })).status).toBe(204);
      expect((await get(u, '/api/push/key')).body.devices).toBe(1);
      expect((await post(u, '/api/push/subscribe').send({ subscription: { endpoint: 'nope', keys: {} } })).status).toBe(400);

      const v0 = (await get(u, '/api/sheet-sync/version')).body.v;
      const before = (await get(u, '/api/push/notifications')).body;
      expect(before).toMatchObject({ items: [], unread: 0, last: null });

      const { DocBotService } = await import('../src/memos/doc-bot.service');
      const base = process.env.APP_BASE_URL ?? 'https://finance.example.test';
      await app.get(DocBotService).notifyUser(u.id, '✍️ Служебная записка TEST-1 на согласование\nАвтор: TESTOV\n• TESTOV MCHJ — 100 UZS', [[{ text: 'PDF', url: `${base}/api/memos/public/x.pdf` }, { text: 'На сайте', url: `${base}/memos` }]]);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.endpoint).toBe(sub.endpoint);
      expect(sent[0]!.payload).toMatchObject({ title: '✍️ Служебная записка TEST-1 на согласование', url: '/memos' });
      expect(sent[0]!.payload.body).toContain('TESTOV MCHJ');

      const list = (await get(u, '/api/push/notifications')).body;
      expect(list.unread).toBe(1);
      expect(list.items[0]).toMatchObject({ title: '✍️ Служебная записка TEST-1 на согласование', url: '/memos', readAt: null });
      expect((await get(u, '/api/sheet-sync/version')).body.v).not.toBe(v0);   // открытые экраны узнают о новом уведомлении сразу

      await app.get(DocBotService).notifyUser(u.id, '💸 По записке TEST-1 поступила оплата');
      const fresh = (await get(u, `/api/push/notifications?after=${list.last}`)).body;
      expect(fresh.fresh.map((n: any) => n.title)).toEqual(['💸 По записке TEST-1 поступила оплата']);
      expect(fresh.unread).toBe(2);
      expect((await post(u, '/api/push/notifications/read')).status).toBe(204);
      expect((await get(u, '/api/push/notifications')).body.unread).toBe(0);
      expect((await get(admin, '/api/push/notifications')).body.items.some((n: any) => n.title.includes('TEST-1'))).toBe(false);   // чужие не видны

      // проверка кнопкой «Включить»: тестовое уведомление себе
      expect((await post(u, '/api/push/test')).body).toEqual({ sent: 1 });

      // устройство перешло к другому сотруднику (вошёл под своим именем) — уведомления первого туда больше не идут
      const other = await user(admin, `push-${uniq()}@e2e.local`, { role: 'MANAGER' });
      expect((await post(other, '/api/push/subscribe').send({ subscription: sub })).status).toBe(204);
      expect((await get(u, '/api/push/key')).body.devices).toBe(0);
      sent.length = 0;
      await app.get(DocBotService).notifyUser(u.id, 'только в колокольчик');
      expect(sent).toHaveLength(0);

      // подписка больше не существует (приложение удалено) — удаляется
      spy.mockImplementation((async () => { throw Object.assign(new Error('gone'), { statusCode: 410 }); }) as never);
      await app.get(DocBotService).notifyUser(other.id, 'проверка');
      expect((await get(other, '/api/push/key')).body.devices).toBe(0);

      const sub2 = subOf(`https://push.example.test/${uniq()}`);
      await post(other, '/api/push/subscribe').send({ subscription: sub2 });
      expect((await s_del(other, '/api/push/subscribe').send({ endpoint: sub2.endpoint })).status).toBe(204);
      expect((await get(other, '/api/push/key')).body.devices).toBe(0);
    } finally { spy.mockRestore(); }
  });
});
