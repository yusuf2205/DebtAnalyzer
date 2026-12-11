import { expect, test } from '@playwright/test';
import { api, loginAs } from '../helpers';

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
    await dlg.getByPlaceholder(/Свой процент/).fill('30%');
    await dlg.getByRole('button', { name: 'Создать' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(m.page.getByRole('status')).toContainText(/Записка CO-\d+ создана/);

    const row = m.page.getByRole('row').filter({ hasText: no });
    await expect(row).toContainText('30 % оплата (Аванс)');
    await expect(row).toContainText('на согласовании');
    const href = await row.getByRole('link', { name: 'Печать' }).getAttribute('href');
    const pdf = await m.page.request.get(href!);
    expect(pdf.headers()['content-type']).toBe('application/pdf');
    expect((await pdf.body()).subarray(0, 4).toString()).toBe('%PDF');

    m.page.on('dialog', (d) => d.accept());
    await row.getByRole('button', { name: 'Отменить' }).click();
    await expect(row).toContainText('отменена');
    await m.ctx.close();
  });

  test('на телефоне поиск и фильтры договоров свёрнуты под кнопкой, на компьютере видны', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    await m.page.goto('/contracts');
    const search = m.page.getByPlaceholder(/Поиск: номер/);
    await expect(search).toBeVisible();
    await m.page.setViewportSize({ width: 390, height: 844 });
    await expect(search).toBeHidden();
    // Карточка договора — коротко: без проекта, суммы, оплачено и исполнителя (подробности по нажатию)
    await expect(m.page.locator('tr.row-link td[data-label="Проект"]').first()).toBeHidden();
    await expect(m.page.locator('tr.row-link td[data-label="Долг"]').first()).toBeVisible();
    await m.page.getByRole('button', { name: /Поиск и фильтры/ }).click();
    await search.fill('MEMO');
    await m.page.getByRole('button', { name: /Скрыть поиск и фильтры/ }).click();
    await expect(search).toBeHidden();
    await expect(m.page.getByRole('button', { name: 'Поиск и фильтры · 1' })).toBeVisible();
    await m.ctx.close();
  });
});
