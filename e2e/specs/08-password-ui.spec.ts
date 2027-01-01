import { expect, test } from '@playwright/test';
import { api, loginAs, answerDialogs, openAccount } from '../helpers';

test.describe('Смена пароля из интерфейса', () => {
  test('ссылка «Сменить пароль» в меню; пароль от 8 символов принимается, короткий и простой — нет; вход с новым паролем', async ({ browser }) => {
    const admin = await loginAs(browser, 'admin');
    const a = await api(admin.page);
    const email = `e2e-pw-${Date.now()}@example.test`;
    expect((await a.post('/users', { email, name: 'Pw User', role: 'VIEWER', password: 'Temp-Pass-01' })).status()).toBe(201);
    expect((await a.post('/users', { email: `short-${Date.now()}@example.test`, name: 'Short', role: 'VIEWER', password: 'abc1234' })).status()).toBe(400); // короче 8 — нельзя

    const ctx = await browser.newContext({ baseURL: 'http://localhost:3100', locale: 'ru-RU', reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    await page.goto('/login');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Пароль').fill('Temp-Pass-01');
    await page.getByRole('button', { name: 'Войти' }).click();
    await expect(page).toHaveURL(/\/change-password/); // обязательная смена при первом входе

    await page.getByPlaceholder('Текущий пароль', { exact: true }).fill('Temp-Pass-01');
    await page.getByPlaceholder('Новый пароль', { exact: true }).fill('abc');
    await page.getByPlaceholder('Повторите новый пароль').fill('abc');
    await page.getByRole('button', { name: 'Сменить пароль' }).click();
    await expect(page).toHaveURL(/\/change-password/); // 3 символа: отклонено (браузерной проверкой или сервером)

    await page.getByPlaceholder('Новый пароль', { exact: true }).fill('12345678');
    await page.getByPlaceholder('Повторите новый пароль').fill('12345678');
    await page.getByRole('button', { name: 'Сменить пароль' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'слишком простой' })).toBeVisible(); // сервер: последовательность
    await expect(page).toHaveURL(/\/change-password/);

    await page.getByPlaceholder('Новый пароль', { exact: true }).fill('синий кот 7');
    await page.getByPlaceholder('Повторите новый пароль').fill('синий кот 7');
    await page.getByRole('button', { name: 'Сменить пароль' }).click();
    await expect(page).toHaveURL(/\/dashboard/);

    // добровольная смена через ссылку в меню
    await (await openAccount(page)).getByRole('link', { name: 'Сменить пароль' }).click();
    await expect(page).toHaveURL(/\/change-password/);
    await page.getByPlaceholder('Текущий пароль', { exact: true }).fill('синий кот 7');
    await page.getByPlaceholder('Новый пароль', { exact: true }).fill('mango-river-41');
    await page.getByPlaceholder('Повторите новый пароль').fill('mango-river-41');
    await page.getByRole('button', { name: 'Сменить пароль' }).click();
    await expect(page).toHaveURL(/\/dashboard/);

    // вход с новым паролем
    await (await openAccount(page)).getByRole('button', { name: 'Выйти' }).click();
    await expect(page).toHaveURL(/\/login/);
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Пароль').fill('mango-river-41');
    await page.getByRole('button', { name: 'Войти' }).click();
    await expect(page).toHaveURL(/\/dashboard/);

    // сервер отклоняет короткий пароль независимо от браузерной проверки
    const me = await (await page.request.get('/api/auth/me')).json();
    const r = await page.request.post('/api/auth/change-password', { data: { current: 'mango-river-41', next: 'abc12' }, headers: { 'x-csrf-token': me.user.csrfToken } });
    expect(r.status()).toBe(400);
    await ctx.close(); await admin.ctx.close();
  });

  test('«Пользователи» → «Сбросить пароль»: временный пароль, блокировка снята, при входе — обязательная смена', async ({ browser }) => {
    const admin = await loginAs(browser, 'admin');
    const a = await api(admin.page);
    const email = `e2e-reset-${Date.now()}@example.test`;
    expect((await a.post('/users', { email, name: 'Reset User', role: 'VIEWER', password: 'First-Pass-01' })).status()).toBe(201);
    let answer = 'short';
    await answerDialogs(admin.page, () => answer);
    await admin.page.goto('/users');
    const row = admin.page.getByRole('row').filter({ hasText: email });
    await row.getByRole('button', { name: 'Сбросить пароль' }).click();
    await expect(admin.page.getByRole('alert').filter({ hasText: 'не менее 8' })).toBeVisible();   // короткий временный — нельзя
    answer = 'Reset-Temp-77';
    await row.getByRole('button', { name: 'Сбросить пароль' }).click();
    await expect(admin.page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0);
    await expect(row).toContainText('смена пароля');

    const ctx = await browser.newContext({ baseURL: 'http://localhost:3100', locale: 'ru-RU', reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    await page.goto('/login');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Пароль').fill('Reset-Temp-77');
    await page.getByRole('button', { name: 'Войти' }).click();
    await expect(page).toHaveURL(/\/change-password/);
    await ctx.close(); await admin.ctx.close();
  });
});
