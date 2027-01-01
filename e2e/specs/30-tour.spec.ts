import { expect, test, type Page } from '@playwright/test';
import { loginAs, openAccount } from '../helpers';

/** Подсказки для новых пользователей: знакомство с сайтом при первом входе, только по своим разделам; заново — «Подсказки». */
async function setTour(page: Page, enabled: boolean) {
  const me = await (await page.request.get('/api/auth/me')).json();
  const r = await page.request.put('/api/auth/tour/settings', { data: { enabled }, headers: { 'x-csrf-token': me.user.csrfToken } });
  expect(r.status()).toBe(200);
}

test.describe('Подсказки для новых пользователей', () => {
  test('при первом входе — знакомство по шагам, подсвечены кнопки; второй раз не показывается; «Подсказки» — заново; на телефоне помещается', async ({ browser }) => {
    const a = await loginAs(browser, 'admin');
    await setTour(a.page, true);
    try {
      const m = await loginAs(browser, 'manager');
      const page = m.page;
      const tour = page.getByRole('dialog', { name: 'Добро пожаловать!' });
      await expect(tour).toBeVisible();
      await expect(page.getByText(/^1 из \d+$/)).toBeVisible();

      const titles: string[] = [];
      for (let n = 0; n < 40; n++) {
        titles.push((await page.locator('#tour-title').textContent()) ?? '');
        if (titles.at(-1) === 'Загрузить договор') await expect(page.locator('.tour-spot')).toBeVisible();   // подсвечена кнопка в шапке
        const done = page.getByRole('button', { name: 'Готово' });
        if (await done.isVisible()) { await done.click(); break; }
        await page.getByRole('button', { name: 'Далее →' }).click();
      }
      expect(titles).toEqual(expect.arrayContaining(['Добро пожаловать!', 'Загрузить договор', 'Поиск по сайту', 'Договоры', 'Бот в Telegram', 'Готово!']));
      expect(titles).not.toContain('Пользователи и роли');    // у менеджера нет этого раздела — и подсказки о нём нет
      await expect(page.getByTestId('tour')).toHaveCount(0);

      await page.reload();
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
      await page.waitForTimeout(1500);
      await expect(page.getByTestId('tour')).toHaveCount(0);  // прошёл один раз — больше сам не появляется

      // с анимацией (как у обычного пользователя): переходы между шагами и плавное закрытие не мешают работе
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await (await openAccount(page)).getByRole('button', { name: 'Подсказки' }).click();
      await expect(page.getByRole('dialog', { name: 'Добро пожаловать!' })).toBeVisible();
      await page.getByRole('button', { name: 'Далее →' }).click();
      await expect(page.getByRole('dialog', { name: 'Загрузить договор' })).toBeVisible();
      const spot = await page.locator('.topbar-cta').boundingBox();
      await expect.poll(async () => Math.round((await page.locator('.tour-spot').boundingBox())!.x)).toBe(Math.round(spot!.x - 6)); // подсветка доехала до кнопки
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('tour')).toHaveCount(0);

      // Телефон: через «Ещё» → «Подсказки»; карточка и подсветка не выходят за экран
      await page.setViewportSize({ width: 390, height: 780 });
      await page.getByRole('button', { name: 'Ещё: полное меню' }).click();
      await (await openAccount(page, page.getByRole('dialog', { name: 'Меню' }))).getByRole('button', { name: 'Подсказки' }).click();
      await expect(page.getByRole('dialog', { name: 'Добро пожаловать!' })).toBeVisible();
      await page.getByRole('button', { name: 'Далее →' }).click();
      await expect(page.getByRole('dialog', { name: 'Загрузить договор' })).toBeVisible();
      for (const sel of ['.tour-card', '.tour-spot']) {
        const b = (await page.locator(sel).boundingBox())!;
        expect(b.x).toBeGreaterThanOrEqual(0); expect(b.x + b.width).toBeLessThanOrEqual(390);
      }
      await page.getByRole('button', { name: 'Пропустить' }).click();
      await expect(page.getByTestId('tour')).toHaveCount(0);
      await m.ctx.close();
    } finally {
      await setTour(a.page, false);
      await a.ctx.close();
    }
  });
});
