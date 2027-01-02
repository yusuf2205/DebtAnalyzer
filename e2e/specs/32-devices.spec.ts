import { expect, test } from '@playwright/test';
import { answerDialogs, api, loginAs, openAccount } from '../helpers';

/** Связка компьютера и телефона: вход по QR, телефон как сканер, «Открыть на телефоне», «Продолжить», черновики, мои устройства, без интернета. */
test.describe('Компьютер и телефон', () => {
  test('вход на компьютере по QR-коду: телефон разрешает — компьютер входит сам, без пароля', async ({ browser }) => {
    const phone = await loginAs(browser, 'manager', { phone: true });
    const pcCtx = await browser.newContext({ baseURL: 'http://localhost:3100', locale: 'ru-RU', reducedMotion: 'reduce' });
    const pc = await pcCtx.newPage();
    await pc.goto('/login');
    await pc.getByRole('button', { name: '📱 Вход по QR-коду с телефона' }).click();
    const qr = pc.getByRole('img', { name: 'QR-код для входа' });
    await expect(qr.locator('svg')).toBeVisible();
    const url = await qr.getAttribute('data-qr');
    expect(url).toMatch(/\/link#[0-9a-f-]{36}\.[A-Za-z0-9_-]{20,}$/);

    // телефон «сканирует» QR-код: открывает ссылку — видит, какой компьютер просит войти
    await phone.page.goto(url!);
    await expect(phone.page.getByRole('heading', { name: 'Войти на компьютере?' })).toBeVisible();
    await expect(phone.page.getByText(/Windows|Linux|Mac/).first()).toBeVisible();
    await phone.page.getByRole('button', { name: '✅ Разрешить вход' }).click();
    await expect(phone.page.getByText('Вход разрешён')).toBeVisible();

    await expect(pc).toHaveURL(/\/dashboard/, { timeout: 15_000 });       // компьютер вошёл сам
    await expect(pc.getByRole('complementary').getByRole('button', { name: /^Меню профиля/ })).toBeVisible();
    // тот же QR-код второй раз не сработает
    await phone.page.goto('/dashboard'); await phone.page.goto(url!);
    await expect(phone.page.getByText('уже использован')).toBeVisible();
    await pcCtx.close(); await phone.ctx.close();
  });

  test('мои устройства: видно компьютер и телефон; «Выйти» на телефоне — телефон разлогинен', async ({ browser }) => {
    const pc = await loginAs(browser, 'manager');
    const phone = await loginAs(browser, 'manager', { phone: true });
    const menu = await openAccount(pc.page);
    await menu.getByRole('link', { name: 'Мои устройства' }).click();
    await expect(pc.page).toHaveURL(/\/devices$/);
    const list = pc.page.getByRole('list', { name: 'Устройства' });
    await expect(list.getByText('это устройство')).toBeVisible();
    const row = list.getByRole('listitem').filter({ hasText: 'Android · Chrome' }).first();
    await expect(row).toBeVisible();
    await answerDialogs(pc.page);
    await row.getByRole('button', { name: /^Выйти на устройстве Android/ }).click();
    await expect(pc.page.getByText('Выполнен выход на устройстве «Android · Chrome»')).toBeVisible();
    await phone.page.reload();
    await expect(phone.page).toHaveURL(/\/login/);
    await pc.ctx.close(); await phone.ctx.close();
  });

  test('телефон как сканер: «Сфотографировать телефоном» на компьютере — снимок с телефона сразу в «Загрузить договор»', async ({ browser }) => {
    const pc = await loginAs(browser, 'manager');
    const phone = await loginAs(browser, 'manager', { phone: true });
    await pc.page.goto('/upload');
    await pc.page.getByRole('button', { name: '📱 Сфотографировать телефоном' }).click();
    const dlg = pc.page.getByRole('dialog', { name: 'Сфотографировать телефоном' });
    const url = await dlg.getByRole('img', { name: 'QR-код для телефона' }).getAttribute('data-qr');
    expect(url).toContain('/link#');
    await expect(dlg.getByText('Жду снимок с телефона…')).toBeVisible();

    await phone.page.goto(url!);
    await expect(phone.page.getByRole('heading', { name: 'Снимок для компьютера' })).toBeVisible();
    await phone.page.getByLabel('Файл с телефона').setInputFiles({ name: 'Договор TEST-PHONE.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 TESTOV') });
    await expect(phone.page.getByText('✅ Договор TEST-PHONE.pdf — на компьютере')).toBeVisible();

    await expect(dlg.getByText('Получено с телефона: 1')).toBeVisible({ timeout: 15_000 });
    await dlg.getByRole('button', { name: 'Готово' }).click();
    await expect(pc.page.getByText('📎 Договор TEST-PHONE.pdf')).toBeVisible();   // файл уже читается на компьютере
    await pc.ctx.close(); await phone.ctx.close();
  });

  test('«Продолжить с того места»: карточка, открытая на компьютере, предлагается на телефоне; «Открыть на телефоне» — QR-код страницы', async ({ browser }) => {
    const pc = await loginAs(browser, 'manager');
    const a = await api(pc.page);
    const c = (await a.get('/contracts?pageSize=1')).items[0];
    expect(c).toBeTruthy();
    await pc.page.goto(`/contracts/${c.id}`);
    await expect(pc.page.locator('main h1')).toBeVisible();
    await pc.page.waitForTimeout(2000);   // карточка запоминается через 1,5 с после открытия

    // «Открыть на телефоне»: QR-код этой страницы и отправка уведомлением
    const menu = await openAccount(pc.page);
    await menu.getByRole('button', { name: 'Открыть на телефоне' }).click();
    const dlg = pc.page.getByRole('dialog', { name: 'Открыть на телефоне' });
    expect(await dlg.getByRole('img', { name: 'QR-код этой страницы' }).getAttribute('data-qr')).toContain(`/contracts/${c.id}`);
    await dlg.getByRole('button', { name: /Отправить уведомлением на телефон/ }).click();
    await expect(dlg.getByRole('status')).toContainText(/не включены уведомления|Отправлено/);
    await dlg.getByRole('button', { name: 'Закрыть' }).click();

    const phone = await loginAs(browser, 'manager', { phone: true });
    const bar = phone.page.getByRole('status').filter({ hasText: 'Продолжить:' });
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('на компьютере');
    await bar.getByRole('link', { name: 'Открыть' }).click();
    await expect(phone.page).toHaveURL(new RegExp(`/contracts/${c.id}`));
    await expect(bar).toHaveCount(0);
    await pc.ctx.close(); await phone.ctx.close();
  });

  test('общий черновик: платёж начали на телефоне — продолжили на компьютере', async ({ browser }) => {
    const phone = await loginAs(browser, 'manager', { phone: true });
    const me = await (await phone.page.request.get('/api/auth/me')).json();
    await phone.page.request.delete('/api/devices/drafts/payment-new', { headers: { 'x-csrf-token': me.user.csrfToken } });   // чистый старт
    await phone.page.goto('/payments/new');
    await phone.page.getByLabel('Комментарий').fill('TESTOV черновик с телефона');
    await phone.page.waitForTimeout(1800);   // сохраняется через секунду после ввода
    const pc = await loginAs(browser, 'manager');
    await pc.page.goto('/payments/new');
    await expect(pc.page.getByText(/Есть незаконченный черновик \(Android · Chrome\)/)).toBeVisible();
    await pc.page.getByRole('button', { name: 'Продолжить черновик' }).click();
    await expect(pc.page.getByLabel('Комментарий')).toHaveValue('TESTOV черновик с телефона');
    await pc.page.getByLabel('Комментарий').fill('');
    await pc.page.waitForTimeout(1800);      // очистили — черновик удалён
    await phone.page.goto('/dashboard'); await phone.page.goto('/payments/new');
    await expect(phone.page.getByLabel('Комментарий')).toBeVisible();
    await expect(phone.page.getByText('Есть незаконченный черновик')).toHaveCount(0);
    await pc.ctx.close(); await phone.ctx.close();
  });

  test('без интернета: открытые раньше страницы показываются из сохранённой копии с плашкой; выход удаляет сохранённое', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    const page = m.page;
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await page.goto('/contracts');
    const first = page.locator('main table tbody tr, main [role="row"]').first();
    await expect(first).toBeVisible();
    await expect.poll(() => page.evaluate(async () => (await (await caches.open('pf-data')).keys()).some((r) => r.url.includes('/api/contracts')))).toBe(true);

    await m.ctx.setOffline(true);
    await page.reload();
    await expect(page.getByText(/Нет интернета — показаны сохранённые/)).toBeVisible();
    await expect(first).toBeVisible();
    await m.ctx.setOffline(false);

    const menu = await openAccount(page);
    await menu.getByRole('button', { name: 'Выйти' }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect.poll(() => page.evaluate(async () => (await (await caches.open('pf-data')).keys()).length)).toBe(0);
    await m.ctx.close();
  });
});
