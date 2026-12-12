import { expect, test } from '@playwright/test';

test.describe('Установка приложений', () => {
  test('страница «Установить приложение» открывается без входа; ссылки на Android, Windows, Linux; инструкция для iPhone', async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: 'http://localhost:3100', locale: 'ru-RU', reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    await page.goto('/login');
    await page.getByRole('link', { name: /Установить приложение/ }).click();
    await expect(page).toHaveURL(/\/install$/);
    await expect(page.getByRole('heading', { name: 'Установить Procurement Finance' })).toBeVisible();

    const apk = page.getByRole('link', { name: /Скачать для Android/ });
    expect(await apk.getAttribute('href')).toBe('/downloads/ProcurementFinance.apk');
    const r = await page.request.get('/downloads/ProcurementFinance.apk');
    expect(r.status()).toBe(200);
    const body = await r.body();
    expect(body.subarray(0, 2).toString()).toBe('PK'); // APK — zip-архив
    expect(body.length).toBeGreaterThan(100_000);

    expect(await page.getByRole('link', { name: /Скачать для Windows/ }).getAttribute('href')).toMatch(/releases\/download\/apps\/ProcurementFinance-Setup\.exe$/);
    expect(await page.getByRole('link', { name: 'AppImage' }).getAttribute('href')).toMatch(/ProcurementFinance\.AppImage$/);
    await expect(page.getByRole('region', { name: 'iPhone и iPad' })).toContainText('На экран „Домой“');
    await expect(page).toHaveURL(/\/install$/); // без входа не перебрасывает на /login
    await ctx.close();
  });

  test('assetlinks.json связывает сайт с Android-приложением (иначе в приложении была бы адресная строка)', async ({ request }) => {
    const r = await request.get('http://localhost:3100/.well-known/assetlinks.json', { maxRedirects: 0 });
    expect(r.status()).toBe(200);
    expect(r.headers()['content-type']).toContain('application/json');
    const j = await r.json();
    expect(j[0].target).toMatchObject({ namespace: 'android_app', package_name: 'uz.toppro.finance' });
    expect(j[0].target.sha256_cert_fingerprints[0]).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  });
});
