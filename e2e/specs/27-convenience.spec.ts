import { expect, test } from '@playwright/test';
import ExcelJS from 'exceljs';
import { readFile } from 'node:fs/promises';
import { api, loginAs, openAccount } from '../helpers';

const uniq = () => Math.random().toString(36).slice(2, 8);

test.describe('Удобство: поиск в шапке, комментарии, выгрузка записок, крупный шрифт', () => {
  test('поиск в шапке находит договор и служебную записку; комментарий в карточке договора; выгрузка записок в Excel', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'manager');
    const a = await api(page);
    const name = `E2E-CONV ${uniq()} MCHJ`;
    const s = await (await a.post('/suppliers', { name })).json();
    const num = `CV-${uniq()}`;
    const c = await (await a.post('/contracts', { supplierId: s.id, number: num, amount: '2000000', currency: 'UZS', openingPaid: '0' })).json();
    const p = await a.get('/memos/profile');
    if (!p.complete) await (await page.request.put('/api/memos/profile', { data: { name: 'Менеджер Е2Е', phone: '90 111 22 33', start: 'E2E-500' }, headers: { 'x-csrf-token': (await (await page.request.get('/api/auth/me')).json()).user.csrfToken } })).json();
    const memo = await (await a.post('/memos', { contractId: c.id, option: 'rest' })).json();

    // Поле поиска в шапке — на каждой странице
    await page.goto('/dashboard');
    await page.getByRole('button', { name: 'Поиск по сайту (Ctrl+K)' }).click();
    const dlg = page.getByRole('dialog', { name: 'Быстрый поиск' });
    await dlg.getByRole('combobox').fill(memo.number);
    await expect(dlg.getByText('Служебные записки')).toBeVisible();
    await dlg.getByRole('option', { name: new RegExp(memo.number) }).click();
    await expect(page).toHaveURL(/\/memos\?q=/);
    await expect(page.getByRole('status').filter({ hasText: 'Найдено по' })).toContainText('1');
    await page.getByRole('button', { name: 'Показать все записки' }).click();

    await page.getByRole('button', { name: 'Поиск по сайту (Ctrl+K)' }).click();
    await dlg.getByRole('combobox').fill(num);
    await dlg.getByRole('option', { name: new RegExp(num) }).first().click();
    await expect(page).toHaveURL(new RegExp(`/contracts/${c.id}$`));

    // Комментарий к договору
    const box = page.getByRole('region', { name: 'Комментарии' });
    await box.getByLabel('Новый комментарий').fill('поставщик просил перенести на 15-е');
    await box.getByRole('button', { name: 'Добавить' }).click();
    await expect(box.getByText('поставщик просил перенести на 15-е')).toBeVisible();
    await expect(box.getByRole('heading')).toContainText('(1)');
    await page.reload();
    await expect(page.getByRole('region', { name: 'Комментарии' }).getByText('поставщик просил перенести на 15-е')).toBeVisible();

    // Выгрузка записок за период
    await page.goto('/memos');
    await page.getByRole('button', { name: '⬇ Выгрузить за период' }).click();
    const ex = page.getByRole('dialog', { name: 'Выгрузить служебные записки за период' });
    const [dl] = await Promise.all([page.waitForEvent('download'), ex.getByRole('button', { name: '📊 Excel' }).click()]);
    expect(dl.suggestedFilename()).toMatch(/^Служебные записки .+\.xlsx$/);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(await readFile((await dl.path())!) as any);
    const vals: unknown[] = []; wb.worksheets[0]!.eachRow((r) => vals.push(...(r.values as unknown[])));
    expect(vals).toContain(memo.number);
    // Пустой период — понятная ошибка, а не пустой файл
    await ex.getByLabel('С даты').fill('2001-01-01'); await ex.getByLabel('По дату').fill('2001-01-31');
    await ex.getByRole('button', { name: '📊 Excel' }).click();
    await expect(ex.getByRole('alert')).toContainText('За этот период записок нет');
    await ctx.close();
  });

  test('сумма в полях ввода — с пробелами между разрядами («5 488 000»), на сервер уходит число', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'manager');
    await page.goto('/contracts/new');
    const amt = page.getByLabel('Сумма', { exact: true });
    await amt.fill('5488000');
    await expect(amt).toHaveValue('5 488 000');
    await amt.press('End'); await amt.pressSequentially(',5');
    await expect(amt).toHaveValue('5 488 000,5');
    await amt.fill('12 040 000,00');
    await expect(amt).toHaveValue('12 040 000,00');
    await ctx.close();
  });

  test('крупный шрифт и тёмная тема запоминаются после перезагрузки', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'viewer');
    const size = () => page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize));
    const before = await size();
    await (await openAccount(page)).getByRole('button', { name: 'Крупный шрифт' }).click();
    await expect(page.locator('html')).toHaveClass(/font-big/);
    expect(await size()).toBeGreaterThan(before);
    await page.getByRole('button', { name: 'Тёмная тема' }).click();
    await page.reload();
    await expect(page.locator('html')).toHaveClass(/font-big/);
    await expect(page.locator('html')).toHaveClass(/dark/);
    if (process.env.E2E_SHOTS) { await page.waitForTimeout(800); await page.screenshot({ path: `${process.env.E2E_SHOTS}/big-dark.png` }); }
    await (await openAccount(page)).getByRole('button', { name: 'Обычный шрифт' }).click();
    await page.getByRole('button', { name: 'Светлая тема' }).click();
    await expect(page.locator('html')).not.toHaveClass(/font-big/);
    await ctx.close();
  });
});
