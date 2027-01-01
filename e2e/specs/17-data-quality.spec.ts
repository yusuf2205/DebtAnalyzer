import { expect, test } from '@playwright/test';
import { api, loginAs, registryXlsx, answerDialogs, openAccount } from '../helpers';

test.describe('Качество данных, установка приложения, настройки', () => {
  test('строка без валюты: плашка на Dashboard → «Качество данных» → выбрать валюту → договор загружен', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'admin');
    await answerDialogs(page);
    const me = await (await page.request.get('/api/auth/me')).json();
    const headers = { 'x-csrf-token': me.user.csrfToken };
    const buf = await registryXlsx([
      { supplier: 'E2E-DQ LLC', number: 'E2E-DQ-1', amount: 700, paid: 0, currency: null },
      { supplier: 'E2E-DQ LLC', number: 'E2E-DQ-2', amount: 300, paid: 0, currency: 'USD' },
    ]);
    const up = await (await page.request.post('/api/imports', { multipart: { file: { name: 'dq.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: buf } }, headers })).json();
    expect((await page.request.post(`/api/imports/${up.id}/analyze`, { data: { sheetName: 'Реестр договоров' }, headers })).status()).toBe(201);
    expect((await page.request.post(`/api/imports/${up.id}/commit`, { data: { planYear: 2026, confirm: true }, headers })).status()).toBe(201);

    await page.goto('/dashboard');
    const banner = page.getByRole('link', { name: /строка реестра не загружена/ });
    await expect(banner).toBeVisible();
    await banner.click();
    await expect(page).toHaveURL(/\/data-quality/);
    await expect(page.getByRole('heading', { name: 'Качество данных' })).toBeVisible();
    await expect(page.getByRole('complementary').getByRole('link', { name: /Качество данных/ })).toBeVisible();

    const row = page.getByRole('listitem').filter({ hasText: 'E2E-DQ-1' });
    await expect(row).toContainText('Не указана валюта');
    await row.getByRole('button', { name: 'UZS' }).click();
    await row.getByRole('button', { name: 'Загрузить договор' }).click();
    await expect(page.getByText('Все строки реестра загружены.')).toBeVisible();
    const list = await (await api(page)).get('/contracts?pageSize=50&q=E2E-DQ-1');
    expect(list.items.find((c: any) => c.number === 'E2E-DQ-1')).toMatchObject({ currency: 'UZS' });
    await page.goto('/dashboard');
    await expect(page.getByRole('link', { name: /реестра не загружен/ })).toHaveCount(0);
    await ctx.close();
  });

  test('наблюдатель видит «Качество данных», но не загружает договоры; кнопка «Установить приложение» объясняет установку', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'viewer');
    await page.goto('/data-quality');
    await expect(page.getByRole('heading', { name: 'Качество данных' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Загрузить договор' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Разобрано' })).toHaveCount(0);
    const install = (await openAccount(page)).getByRole('button', { name: 'Установить приложение' });
    await expect(install).toBeVisible();
    // Windows: сама выбирает установщик для Windows, скачивает его в новой вкладке и показывает шаги; система остаётся открытой
    // вкладка с noopener сначала пустая — ждём сам запрос установщика, а не адрес вкладки
    const tab = ctx.waitForEvent('page');
    const req = ctx.waitForEvent('request', (r) => r.url().includes('ProcurementFinance-Setup.exe'));
    await install.click();
    await tab;
    expect((await req).url()).toContain('ProcurementFinance-Setup.exe');
    await expect(page.getByRole('dialog', { name: 'Установить приложение' })).toContainText(/Скачивание приложения для Windows началось/);
    await expect(page).toHaveURL(/\/data-quality/);
    await ctx.close();
  });

  test('уведомления: переключатель изменений из таблицы; «Система»: инструкция по входу без кода', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'admin');
    await page.goto('/notifications');
    await expect(page.getByLabel(/изменениях денег в Google Sheets/)).toBeChecked();
    await page.goto('/system');
    await page.getByText('Вход без кода на почту (Cloudflare Access)').click();
    await expect(page.getByText(/Session Duration/)).toBeVisible();
    await ctx.close();
  });
});
