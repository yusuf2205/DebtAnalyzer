import { expect, test } from '@playwright/test';
import { api, loginAs } from '../helpers';

const uniq = () => Math.random().toString(36).slice(2, 8);

test.describe('Проекты и заказы', () => {
  test('поиск по номеру заказа: договоры, поставщики, закуплено и сколько ушло денег; переход из поиска в шапке', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'manager');
    const a = await api(page);
    const order = `8${String(Date.now()).slice(-7)}`;
    for (const [i, paid] of [['1', '1500000'], ['2', '0']] as const) {
      const s = await (await a.post('/suppliers', { name: `E2E-PRJ ${i} ${uniq()} MCHJ` })).json();
      await a.post('/contracts', { supplierId: s.id, number: `PRJ-${i}-${uniq()}`, project: order, amount: '2000000', currency: 'UZS', openingPaid: paid, goods: 'Кабель ВВГ' });
    }

    await page.goto('/projects');
    await page.getByLabel('Поиск проекта или заказа').fill(order);
    await expect(page.getByText('Найдено: 1')).toBeVisible();
    await page.getByRole('button', { name: order, exact: true }).click();
    await expect(page.getByRole('heading', { name: `Заказ / проект: ${order}` })).toBeVisible();
    await expect(page.getByText('Ушло денег (оплачено)').locator('..')).toContainText('1 500 000');
    await expect(page.getByText('Закуплено (сумма договоров)').locator('..')).toContainText('4 000 000');
    await expect(page.getByRole('region', { name: 'Поставщики заказа' }).getByRole('row')).toHaveCount(3);
    await expect(page.getByRole('region', { name: 'Договоры заказа' })).toContainText('Кабель ВВГ');
    await page.reload();   // ссылка на проект сохраняется в адресе
    await expect(page.getByRole('heading', { name: `Заказ / проект: ${order}` })).toBeVisible();

    await page.goto('/dashboard');
    await page.getByRole('button', { name: 'Поиск по сайту (Ctrl+K)' }).click();
    const dlg = page.getByRole('dialog', { name: 'Быстрый поиск' });
    await dlg.getByRole('combobox').fill(order);
    await expect(dlg.getByText('Проекты и заказы')).toBeVisible();
    await dlg.getByRole('option', { name: new RegExp(`^${order}`) }).click();
    await expect(page.getByRole('heading', { name: `Заказ / проект: ${order}` })).toBeVisible();
    await ctx.close();
  });
});
