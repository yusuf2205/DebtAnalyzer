import { expect, test } from '@playwright/test';
import { api, loginAs, USERS } from '../helpers';

const uniq = () => Math.random().toString(36).slice(2, 8);

test.describe('История цен и вход с кодом', () => {
  test('товары в карточке договора: сравнение с прошлой покупкой; страница «История цен»', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'manager');
    const a = await api(page);
    const tag = uniq();
    const item = `Цемент М400 ${tag}`;
    const ids: string[] = [];
    for (const [i, date, price] of [['1', '2026-10-01', '50000'], ['2', '2026-12-01', '55000']] as const) {
      const s = await (await a.post('/suppliers', { name: `E2E-PRICE ${i} ${tag} MCHJ` })).json();
      const c = await (await a.post('/contracts', { supplierId: s.id, number: `PRC-${i}-${tag}`, contractDate: date, amount: '10000000', currency: 'UZS', openingPaid: '0' })).json();
      ids.push(c.id);
      if (i === '1') expect((await a.post(`/contracts/${c.id}/items`, { name: item, unit: 'мешок', qty: '100', price })).status()).toBe(201);
    }

    // Второй договор: добавляем товар в карточке — сразу видно, что дороже на 10%
    await page.goto(`/contracts/${ids[1]}`);
    const box = page.getByRole('region', { name: 'Товары' });
    await box.getByRole('button', { name: '+ Товар' }).click();
    await box.getByLabel('Товар').fill(item.toLowerCase());
    await box.getByLabel('Кол-во').fill('200');
    await box.getByLabel(/Цена/).fill('55 000');
    await box.getByRole('button', { name: 'Добавить' }).click();
    await expect(box.getByText('▲ +10%')).toBeVisible();
    await expect(box.getByText(/дешевле было: 50\s000,00/)).toBeVisible();

    await page.goto('/prices');
    await page.getByLabel('Поиск товара').fill(`цемент ${tag}`);
    await expect(page.getByText('Найдено товаров: 1')).toBeVisible();
    await page.getByRole('button', { name: new RegExp(item, 'i') }).click();
    await expect(page.getByText('Самая низкая').locator('..')).toContainText(/50\s000/);
    await expect(page.getByRole('region', { name: 'Все покупки' }).getByRole('row')).toHaveCount(3);
    await ctx.close();
  });

  test('страница входа: шаг с кодом, «отправить ещё раз», ошибка неверного кода', async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: 'http://localhost:3100', locale: 'ru-RU' });
    const page = await ctx.newPage();
    const challenge = { id: '00000000-0000-4000-8000-000000000001', channel: 'telegram', hint: 'Telegram (бот документов)' };
    // Код приходит в Telegram — в тесте ответы сервера подменяются, а вход завершается настоящим паролем
    await page.route('**/api/auth/login', (r) => r.fulfill({ json: { twoFactor: challenge } }));
    await page.route('**/api/auth/login/resend', (r) => r.fulfill({ json: { twoFactor: challenge } }));
    await page.route('**/api/auth/login/code', async (r) => {
      const body = r.request().postDataJSON();
      if (body.code !== '123456') return r.fulfill({ status: 401, json: { message: 'Неверный код (осталось попыток: 4)' } });
      const real = await page.request.post('/api/auth/login', { data: { email: USERS.viewer.email, password: USERS.viewer.password } });
      return r.fulfill({ json: await real.json() });
    });
    await page.goto('/login');
    await page.getByLabel('Email').fill(USERS.viewer.email);
    await page.getByLabel('Пароль').fill(USERS.viewer.password);
    await page.getByRole('button', { name: 'Войти' }).click();
    await expect(page.getByText('Код для входа отправлен: Telegram (бот документов)')).toBeVisible();
    const input = page.getByLabel('Код для входа');
    await input.fill('000000');
    await page.getByRole('button', { name: 'Подтвердить' }).click();
    await expect(page.getByText('Неверный код (осталось попыток: 4)')).toBeVisible();
    await page.getByRole('button', { name: 'Отправить код ещё раз' }).click();
    await expect(page.getByText('Новый код отправлен: Telegram (бот документов)')).toBeVisible();
    await input.fill('123456');
    await page.getByRole('button', { name: 'Подтвердить' }).click();
    await expect(page).toHaveURL(/\/dashboard/);
    await page.unrouteAll();

    // Настройки «Вход с кодом» — на странице смены пароля
    await page.goto('/change-password');
    const tf = page.getByRole('region', { name: 'Вход с кодом' });
    await expect(tf.getByText('Код в Telegram')).toBeVisible();
    await expect(tf.getByRole('radio', { name: /Выключен/ })).toBeChecked();
    await ctx.close();
  });
});
