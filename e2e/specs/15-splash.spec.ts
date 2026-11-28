import { expect, test } from '@playwright/test';
import { USERS } from '../helpers';

// В остальных тестах заставка отключена (reducedMotion: 'reduce'); здесь — настоящее поведение.
const sizes = [{ w: 320, h: 568, name: 'маленький телефон' }, { w: 390, h: 844, name: 'телефон' }, { w: 1440, h: 900, name: 'ноутбук' }, { w: 3840, h: 2160, name: 'очень большой экран' }];

for (const s of sizes) {
  test(`заставка при входе: ${s.name} (${s.w}×${s.h}) — знак ограничен по размеру и «встаёт» на место`, async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: 'http://localhost:3100', locale: 'ru-RU', viewport: { width: s.w, height: s.h }, reducedMotion: 'no-preference' });
    const page = await ctx.newPage();
    await page.goto('/login');
    await expect(page.locator('html')).toHaveAttribute('data-splash', 'on');
    const mark = page.locator('.pf-splash-mark svg');
    await expect(mark).toBeVisible();
    const box = (await mark.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(87); expect(box.width).toBeLessThanOrEqual(261);   // 88–260 px на любом экране
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(s.w);
    expect(Math.abs(box.x + box.width / 2 - s.w / 2)).toBeLessThan(2);                            // по центру
    await expect(page.locator('form [data-logo-slot]')).toBeHidden();                               // место занято заставкой (знак ещё «летит»)

    await expect(page.locator('html')).toHaveAttribute('data-splash', 'off', { timeout: 10_000 });
    await expect(page.locator('.pf-splash')).toBeHidden();
    const slot = page.locator('form [data-logo-slot]');
    await expect(slot).toBeVisible();
    const sb = (await slot.boundingBox())!;
    expect(sb.width).toBeGreaterThanOrEqual(30); expect(sb.width).toBeLessThanOrEqual(70);         // в карточке входа — компактный знак
    expect(sb.x).toBeGreaterThanOrEqual(0); expect(sb.x + sb.width).toBeLessThanOrEqual(s.w);

    // при обновлении страницы заставка играет снова — полностью, затем знак встаёт на место
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-splash', 'on');
    await expect(page.locator('html')).toHaveAttribute('data-splash', 'off', { timeout: 10_000 });
    await expect(page.locator('form [data-logo-slot]')).toBeVisible();
    await ctx.close();
  });
}

test('заставку можно пропустить кликом; «уменьшить анимации» в системе — заставки нет', async ({ browser }) => {
  const a = await browser.newContext({ baseURL: 'http://localhost:3100', viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference' });
  const p = await a.newPage();
  await p.goto('/login');
  await expect(p.locator('html')).toHaveAttribute('data-splash', 'on');
  await p.locator('.pf-splash').click({ position: { x: 10, y: 10 } });
  await expect(p.locator('html')).toHaveAttribute('data-splash', 'off', { timeout: 6000 });
  await a.close();

  const b = await browser.newContext({ baseURL: 'http://localhost:3100', viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const q = await b.newPage();
  await q.goto('/login');
  await expect(q.locator('html')).toHaveAttribute('data-splash', 'off');
  await expect(q.locator('form [data-logo-slot]')).toBeVisible();
  await b.close();
});

test('после входа знак встаёт в боковое меню (компьютер) и в шапку (телефон)', async ({ browser }) => {
  for (const vp of [{ width: 1440, height: 900, where: 'aside' }, { width: 390, height: 844, where: 'header' }]) {
    const ctx = await browser.newContext({ baseURL: 'http://localhost:3100', locale: 'ru-RU', viewport: { width: vp.width, height: vp.height }, reducedMotion: 'no-preference' });
    const p = await ctx.newPage();
    await p.goto('/login');
    await p.getByLabel('Email').fill(USERS.viewer.email);
    await p.getByLabel('Пароль').fill(USERS.viewer.password);
    // заставка идёт один раз за сеанс: дожидаемся её окончания, затем входим
    await expect(p.locator('html')).toHaveAttribute('data-splash', 'off', { timeout: 10_000 });
    await p.getByRole('button', { name: 'Войти' }).click();
    await expect(p).toHaveURL(/\/dashboard/);
    const slot = p.locator(`${vp.where} [data-logo-slot]`).first();
    await expect(slot).toBeVisible();
    const b = (await slot.boundingBox())!;
    expect(b.width).toBeGreaterThanOrEqual(30); expect(b.width).toBeLessThanOrEqual(50);
    await ctx.close();
  }
});

test('телефон: нижняя панель вкладок как в приложении; на компьютере её нет', async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: 'http://localhost:3100', locale: 'ru-RU', viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const p = await ctx.newPage();
  await p.goto('/login');
  await p.getByLabel('Email').fill(USERS.manager.email);
  await p.getByLabel('Пароль').fill(USERS.manager.password);
  await p.getByRole('button', { name: 'Войти' }).click();
  await expect(p).toHaveURL(/\/dashboard/);
  const bar = p.getByRole('navigation', { name: 'Главные разделы' });
  await expect(bar).toBeVisible();
  await expect(bar.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('aria-current', 'page');
  await bar.getByRole('link', { name: 'Платежи' }).click();
  await expect(p).toHaveURL(/\/payments/);
  await expect(bar.getByRole('link', { name: 'Платежи' })).toHaveAttribute('aria-current', 'page');
  // центральная кнопка «+» — быстрое создание (только то, на что есть права)
  await bar.getByRole('button', { name: 'Создать' }).click();
  const sheet = p.getByRole('dialog', { name: 'Создать' });
  await expect(sheet.getByRole('link', { name: /Платёж/ })).toBeVisible();
  await expect(sheet.getByRole('link', { name: /Курс валюты/ })).toHaveCount(0);   // у менеджера нет права на курсы
  await sheet.getByRole('link', { name: /Платёж/ }).click();
  await expect(p).toHaveURL(/\/payments\/new/);
  await expect(sheet).toHaveCount(0);
  await bar.getByRole('button', { name: /Ещё/ }).click();
  await expect(p.getByRole('dialog', { name: 'Меню' })).toBeVisible();
  await p.keyboard.press('Escape');
  // панель не перекрывает содержимое: последний элемент страницы можно прокрутить выше неё
  const mainBox = await p.locator('main').evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
  expect(mainBox).toBeGreaterThanOrEqual(80);
  await p.setViewportSize({ width: 1280, height: 800 });
  await expect(bar).toBeHidden();
  await ctx.close();
});
