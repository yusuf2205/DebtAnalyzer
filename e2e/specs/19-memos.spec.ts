import { expect, test } from '@playwright/test';
import { api, loginAs, answerDialogs } from '../helpers';

const uniq = () => Math.random().toString(36).slice(2, 8);

test.describe('Меню по разделам и служебные записки', () => {
  test('меню сгруппировано; менеджер создаёт записку на свой процент → заявка, печать PDF, отмена', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    const nav = m.page.getByRole('navigation', { name: 'Разделы', exact: true });
    await expect(nav.getByRole('group', { name: 'Оплата' }).getByRole('link', { name: 'Служебные записки' })).toBeVisible();
    await expect(nav.getByRole('group', { name: 'Учёт' }).getByRole('link', { name: 'Договоры' })).toBeVisible();
    await expect(nav.getByRole('group', { name: 'Администрирование' })).toHaveCount(0); // нет прав ни на один раздел группы

    const a = await api(m.page);
    const s = await (await a.post('/suppliers', { name: `E2E-MEMO ${uniq()}` })).json();
    const no = `MEMO-${uniq()}`;
    await a.post('/contracts', { supplierId: s.id, number: no, amount: '2000000', currency: 'UZS', openingPaid: '0', project: '10260274' });

    await nav.getByRole('link', { name: 'Служебные записки' }).click();
    await expect(m.page.getByRole('heading', { name: 'Служебные записки' })).toBeVisible();
    await m.page.getByRole('button', { name: '+ Записка' }).click();
    const dlg = m.page.getByRole('dialog', { name: 'Новая служебная записка' });
    await dlg.getByLabel('Поиск договора').fill(no);
    await dlg.getByRole('button', { name: new RegExp(no) }).click();
    await expect(dlg.getByText('Остаток к оплате:')).toContainText(/2\s000\s000/);
    // Первая записка: один раз — ФИО, телефон и номер своей серии; до этого создать нельзя
    await expect(dlg.getByLabel('ФИО для записок').or(dlg.getByText(/Ответственный:/))).toBeVisible();   // данные загрузились
    if (await dlg.getByLabel('ФИО для записок').isVisible()) {
      await expect(dlg.getByRole('button', { name: 'Создать' })).toBeDisabled();
      await dlg.getByLabel('ФИО для записок').fill('Менеджер Е2Е');
      await dlg.getByLabel('Рабочий телефон').fill('90 111 22 33');
      await dlg.getByLabel('Номер следующей записки').fill('E2E-100');
      await dlg.getByRole('button', { name: 'Сохранить' }).click();
    }
    await expect(dlg.getByText(/Ответственный: Менеджер Е2Е, \+998 90 111 22 33/)).toBeVisible();
    await dlg.getByPlaceholder(/Свой процент/).fill('30%');
    await dlg.getByRole('button', { name: 'Создать' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(m.page.getByRole('status')).toContainText(/Записка E2E-\d+ создана/);

    const row = m.page.getByRole('row').filter({ hasText: no });
    await expect(row).toContainText('30 % оплата (Аванс)');
    await expect(row).toContainText('на согласовании');

    // Ещё один договор (другой поставщик) — строкой в ту же записку
    const s2 = await (await a.post('/suppliers', { name: `E2E-MEMO2 ${uniq()}` })).json();
    const no2 = `Спецификация № MEMO-${uniq()} от 22 декабря 2026 г. к Договору №1520 от 13 августа 2025 г.`;   // длинный номер, как у спецификаций
    await a.post('/contracts', { supplierId: s2.id, number: no2, amount: '500000', currency: 'UZS', openingPaid: '0' });
    const memoNo = (await m.page.getByRole('status').locator('b').textContent())!;
    await m.page.getByRole('status').getByRole('button', { name: '➕ Добавить ещё договор' }).click();
    const dlg2 = m.page.getByRole('dialog', { name: `Ещё один договор в записку ${memoNo}` });
    await dlg2.getByLabel('Поиск договора').fill(no2);
    await dlg2.getByRole('button', { name: new RegExp(no2) }).click();
    await expect(dlg2.getByText(`В записку ${memoNo} · Ответственный:`, { exact: false })).toBeVisible();
    await dlg2.getByRole('button', { name: /Вся сумма/ }).click();
    await expect(dlg2).toHaveCount(0);
    await expect(m.page.getByRole('status')).toContainText(`В записку ${memoNo} добавлен договор (строка 2)`);
    const line2 = m.page.getByRole('row').filter({ hasText: no2 });
    await expect(line2).toContainText('2.');
    await expect(line2).toContainText(/500\s000/);
    // На ноутбуке таблица записок помещается в свою рамку — без выезда вправо и прокрутки вбок
    await m.page.setViewportSize({ width: 1366, height: 800 });
    const fit = await m.page.locator('table.memo-tbl').evaluate((t) => ({ t: Math.round(t.getBoundingClientRect().right), p: Math.round(t.closest('.panel')!.getBoundingClientRect().right), w: document.documentElement.scrollWidth, v: window.innerWidth }));
    expect(fit.t, JSON.stringify(fit)).toBeLessThanOrEqual(fit.p);
    expect(fit.w, JSON.stringify(fit)).toBeLessThanOrEqual(fit.v);
    if (process.env.E2E_SHOTS) await m.page.screenshot({ path: `${process.env.E2E_SHOTS}/memos-1366.png`, fullPage: true });
    const href = await row.getByRole('link', { name: 'Печать' }).getAttribute('href');
    const pdf = await m.page.request.get(href!);
    expect(pdf.headers()['content-type']).toBe('application/pdf');
    expect((await pdf.body()).subarray(0, 4).toString()).toBe('%PDF');

    await answerDialogs(m.page);
    await row.getByRole('button', { name: 'Отменить' }).click();
    await expect(row).toContainText('отменена');
    await expect(row.getByRole('button', { name: 'Удалить' })).toHaveCount(0);   // менеджер отменённую записку не удаляет
    await m.ctx.close();

    // Админ удаляет отменённую записку полностью
    const ad = await loginAs(browser, 'admin');
    await ad.page.goto('/memos');
    const arow = ad.page.getByRole('row').filter({ hasText: no });
    await answerDialogs(ad.page);
    await arow.getByRole('button', { name: 'Удалить' }).click();
    await expect(ad.page.getByRole('row').filter({ hasText: memoNo })).toHaveCount(0);
    await ad.ctx.close();
  });

  test('на телефоне строка поиска договоров видна сразу, фильтры свёрнуты под кнопкой; на компьютере видно всё', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    await m.page.goto('/contracts');
    const search = m.page.getByPlaceholder(/Поиск: номер/);
    const project = m.page.getByPlaceholder('Проект', { exact: true });
    await expect(search).toBeVisible();
    await expect(project).toBeVisible();
    await m.page.setViewportSize({ width: 390, height: 844 });
    await expect(search).toBeVisible();                              // поиск — всегда на виду и во всю ширину
    const box = (await search.locator('xpath=ancestor::label[1]').boundingBox())!;
    expect(box.width).toBeGreaterThan(300);
    await expect(project).toBeHidden();
    // Карточка договора — коротко: без проекта, суммы, оплачено и исполнителя (подробности по нажатию)
    await expect(m.page.locator('tr.row-link td[data-label="Проект"]').first()).toBeHidden();
    await expect(m.page.locator('tr.row-link td[data-label="Долг"]').first()).toBeVisible();
    await search.fill('MEMO');
    await expect(m.page.getByRole('button', { name: 'Очистить поиск' })).toBeVisible();
    await m.page.getByRole('button', { name: /^▸ Фильтры/ }).click();
    await project.fill('X');
    await m.page.getByRole('button', { name: /Скрыть фильтры/ }).click();
    await expect(project).toBeHidden();
    await expect(m.page.getByRole('button', { name: '▸ Фильтры · 1' })).toBeVisible();

    // Меню телефона: категории свёрнуты, раскрыта только категория текущей страницы
    await m.page.getByRole('button', { name: 'Ещё: полное меню' }).click();
    const menu = m.page.getByRole('navigation', { name: 'Разделы (меню)' });
    await expect(menu.getByRole('link', { name: 'Договоры' })).toBeVisible();      // «Учёт» — текущая категория
    await expect(menu.getByRole('link', { name: 'Заявки на оплату' })).toHaveCount(0);
    await menu.getByRole('button', { name: /Оплата/ }).click();
    await expect(menu.getByRole('link', { name: 'Заявки на оплату' })).toBeVisible();
    await menu.getByRole('button', { name: /Учёт/ }).click();
    await expect(menu.getByRole('link', { name: 'Договоры' })).toHaveCount(0);

    // Главная: «Фильтры» и переключатель показателей в одном ряду
    await m.page.goto('/dashboard');
    const debtTab = m.page.getByRole('group', { name: 'Показатели' }).getByRole('button', { name: 'Долг' });
    await expect(debtTab).toBeVisible(); // данные загружены — раскладка больше не сдвигается
    const fb = await m.page.getByRole('button', { name: /^Фильтры/ }).boundingBox();
    const tb = await debtTab.boundingBox();
    expect(Math.abs(fb!.y - tb!.y)).toBeLessThan(4);
    await m.ctx.close();
  });

  test('Роли и права → Меню: SUPER_ADMIN скрывает «Отчёты» для роли «Просмотр» — пользователь их не видит; вернуть', async ({ browser }) => {
    const a = await loginAs(browser, 'admin');
    const setReports = async (show: boolean) => {
      await a.page.goto('/roles');
      await a.page.getByRole('button', { name: /^Просмотр/ }).click();
      const box = a.page.getByRole('checkbox', { name: 'Показывать «Отчёты» в меню' });
      if (show) await box.check(); else await box.uncheck();
      await a.page.getByRole('button', { name: 'Сохранить изменения' }).click();
      await expect(a.page.getByRole('status')).toContainText('Сохранено');
    };
    await setReports(false);
    try {
      const v = await loginAs(browser, 'viewer');
      const nav = v.page.getByRole('navigation', { name: 'Разделы', exact: true });
      await expect(nav.getByRole('link', { name: 'Договоры' })).toBeVisible();
      await expect(nav.getByRole('link', { name: 'Отчёты' })).toHaveCount(0);
      await v.ctx.close();
    } finally { await setReports(true); }
    const v2 = await loginAs(browser, 'viewer');
    await expect(v2.page.getByRole('navigation', { name: 'Разделы', exact: true }).getByRole('link', { name: 'Отчёты' })).toBeVisible();
    await v2.ctx.close(); await a.ctx.close();
  });
});
