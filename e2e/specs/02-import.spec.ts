import { expect, test } from '@playwright/test';
import { answerDialogs, api, loginAs, registryXlsx } from '../helpers';

test.describe('Импорт реестра (мастер)', () => {
  test('финансист загружает файл, видит проблемы, выбирает валюту и сохраняет; менеджеру импорт недоступен', async ({ browser }) => {
    const file = await registryXlsx([
      { supplier: 'E2E-ALPHA LLC', number: 'E2E-001 от 01.02.2026', amount: 10000, paid: 2000, currency: 'USD' },
      { supplier: 'E2E-BETA MCHJ', number: 'E2E-002', amount: 12085000, paid: 0, currency: 'UZS' },
      { supplier: 'E2E-GAMMA LLC', number: 'E2E-003', amount: 500, paid: 0, currency: null }, // нет валюты -> блокируется
    ]);
    // Менеджер видит только свои договоры — раздела «Импорт» (таблица со всеми договорами) у него нет
    const mgr = await loginAs(browser, 'manager');
    await expect(mgr.page.getByRole('link', { name: 'Импорт' })).toHaveCount(0);
    expect(await (await api(mgr.page)).status('/imports')).toBe(403);

    const fin = await loginAs(browser, 'finance');
    const page = fin.page;
    await page.goto('/imports');
    await page.locator('input[type=file]').setInputFiles({ name: 'registry-e2e.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: file });
    await expect(page).toHaveURL(/\/imports\/[0-9a-f-]{36}/);

    // выбор листа: подходящий предложен автоматически
    await expect(page.getByRole('heading', { name: 'Выберите лист' })).toBeVisible();
    await expect(page.getByRole('radio', { name: /Реестр договоров/ })).toBeChecked();
    await page.getByRole('button', { name: 'Проверить данные' }).click();

    // сводка: строка без валюты заблокирована и названа прямо
    await expect(page.getByText('Строки без валюты: 1')).toBeVisible();
    await expect(page.getByText('Заблокировано').first()).toBeVisible();

    // исправление в предпросмотре: ручной выбор валюты
    await page.getByRole('button', { name: 'Строки', exact: true }).click();
    await page.locator('table select', { hasText: 'выбрать' }).selectOption('USD');
    await page.getByRole('button', { name: 'Сводка' }).click();
    await expect(page.getByText('Строки без валюты')).toHaveCount(0);

    // финансист подтверждает и сохраняет
    await expect(fin.page.getByRole('heading', { name: 'Подтверждение и сохранение' })).toBeVisible();
    await expect(fin.page.getByRole('button', { name: 'Сохранить в систему' })).toBeDisabled(); // без явного подтверждения нельзя
    await fin.page.getByLabel('Я проверил предпросмотр и проблемы').check();
    await fin.page.getByRole('button', { name: 'Сохранить в систему' }).click();
    await expect(fin.page.getByRole('heading', { name: /Импорт сохранён/ })).toBeVisible();
    await expect(fin.page.getByText('Создано договоров').locator('..').getByText('3', { exact: true })).toBeVisible();

    // данные в системе: «Оплачено» из файла — начальный остаток, долг = сумма − оплачено
    const a = await api(fin.page);
    const c = await a.get('/contracts?q=E2E-001');
    expect(c.items).toHaveLength(1);
    expect(c.items[0]).toMatchObject({ amount: '10000.00', openingPaid: '2000.00', debt: '8000.00', currency: 'USD' });
    expect((await a.get('/contracts?q=E2E-')).total).toBe(3);
    expect((await a.get('/payments?q=E2E')).total).toBe(0); // выдуманных платежей нет
    await mgr.ctx.close(); await fin.ctx.close();
  });

  test('повторное сохранение того же импорта невозможно', async ({ browser }) => {
    const fin = await loginAs(browser, 'finance');
    const a = await api(fin.page);
    const batch = (await a.get('/imports'))[0];
    const again = await a.post(`/imports/${batch.id}/commit`, { confirm: true, planYear: 2026 });
    expect(again.status()).toBe(409);
    await fin.ctx.close();
  });

  test('импортные договоры менеджер не видит, пока админ не назначит их ему; в списке у админа видно, кто загрузил', async ({ browser }) => {
    const m0 = await loginAs(browser, 'manager');
    expect((await (await api(m0.page)).get('/contracts?q=E2E-')).total).toBe(0);
    await m0.ctx.close();
    const adm = await loginAs(browser, 'admin');
    const page = adm.page;
    await page.goto('/contracts');
    await page.getByPlaceholder(/Поиск: номер/).fill('E2E-00');
    await expect(page.getByRole('row', { name: /E2E-003/ })).toContainText('импорт / Google Таблица');
    for (const n of ['E2E-001', 'E2E-002', 'E2E-003']) await page.getByRole('row', { name: new RegExp(n) }).getByRole('checkbox').check();
    await expect(page.getByText('Выбрано: 3')).toBeVisible();
    await page.getByLabel('Сотрудник для выбранных').selectOption({ label: 'e2e-mgr · менеджер' });
    await answerDialogs(page, undefined, { once: true });
    await page.getByRole('button', { name: 'Назначить менеджеру' }).click();
    await expect(page.getByRole('status')).toContainText('Изменено: 3');
    await expect(page.getByRole('row', { name: /E2E-001/ })).toContainText('загрузил: e2e-mgr');
    await adm.ctx.close();
  });

  test('созданные договоры и контрагенты видны в интерфейсе', async ({ browser }) => {
    const mgr = await loginAs(browser, 'manager');
    await mgr.page.goto('/contracts');
    await mgr.page.getByPlaceholder(/Поиск: номер/).fill('E2E-00');
    await expect(mgr.page.getByRole('link', { name: /E2E-001/ })).toBeVisible();
    await expect(mgr.page.getByRole('link', { name: /E2E-002/ })).toBeVisible();
    await mgr.page.goto('/suppliers');
    await mgr.page.getByPlaceholder(/Поиск: название/).fill('E2E-ALPHA');
    await expect(mgr.page.getByRole('link', { name: 'E2E-ALPHA LLC' })).toBeVisible();
    await mgr.ctx.close();
  });
});
