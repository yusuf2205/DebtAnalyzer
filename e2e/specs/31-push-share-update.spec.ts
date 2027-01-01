import { expect, test } from '@playwright/test';
import { loginAs } from '../helpers';

/** Уведомления (колокольчик, push), «Поделиться» на Android, обновление сайта и приложения в фоне. */
test.describe('Уведомления, «Поделиться» и обновление в фоне', () => {
  test('колокольчик: новое уведомление появляется сразу, без перезагрузки; включение уведомлений на устройстве', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    const page = m.page;
    await m.ctx.grantPermissions(['notifications']);
    const bell = page.locator('.topbar').getByRole('button', { name: /^Уведомления/ });
    await expect(bell).toBeVisible();

    const me = await (await page.request.get('/api/auth/me')).json();
    await page.request.post('/api/push/test', { headers: { 'x-csrf-token': me.user.csrfToken } });
    await expect(bell).toHaveAccessibleName(/новых 1/);          // пришло без перезагрузки страницы

    await bell.click();
    const panel = page.getByRole('dialog', { name: 'Уведомления' });
    await expect(panel.getByText('🔔 Уведомления включены')).toBeVisible();
    await expect(bell).toHaveAccessibleName('Уведомления');       // открыли — прочитано
    // разрешение уже дано — устройство подписывается само (push, а где его нет — всплывающие, пока приложение открыто)
    await expect(panel.getByText(/push включены|всплывающие включены/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await m.ctx.close();
  });

  test('«Поделиться» → Procurement Finance: файл попадает в «Загрузить договор» и сразу читается', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    const page = m.page;
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    // так Android передаёт файл приложению: POST multipart на /share-target (его принимает служебный скрипт)
    const status = await page.evaluate(async () => {
      const fd = new FormData();
      fd.append('files', new File(['%PDF-1.4 test'], 'Договор TEST-SHARE.pdf', { type: 'application/pdf' }));
      const r = await fetch('/share-target', { method: 'POST', body: fd });
      return { url: r.url, redirected: r.redirected };
    });
    expect(status.redirected).toBe(true);
    expect(status.url).toContain('/upload?shared=1');
    await page.goto('/upload?shared=1');
    await expect(page.getByText('Получено из «Поделиться»: 1 файл')).toBeVisible();
    await expect(page.getByText('Договор TEST-SHARE.pdf')).toBeVisible();
    await expect(page).toHaveURL(/\/upload$/);
    // файл забран — повторно не появится
    await page.reload();
    await expect(page.getByText('Получено из «Поделиться»')).toHaveCount(0);
    await m.ctx.close();
  });

  test('вышла новая версия сайта — следующий переход открывается уже новой версией; устаревшее Android-приложение — плашка «Обновить»', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    const page = m.page;
    await page.route('**/build-id', (r) => r.fulfill({ json: { id: 'new-version' } }));
    await page.evaluate(() => { (window as unknown as { __old: boolean }).__old = true; window.dispatchEvent(new Event('pf-live-open')); });
    await expect(page.locator('html')).toHaveAttribute('data-update', 'ready');
    await page.getByRole('complementary').getByRole('link', { name: 'Договоры' }).click();
    await expect(page).toHaveURL(/\/contracts/);
    expect(await page.evaluate(() => (window as unknown as { __old?: boolean }).__old ?? false)).toBe(false);   // полная загрузка, не переход внутри старой версии
    await page.unroute('**/build-id');

    await page.goto('/dashboard?app=android&v=1');
    const banner = page.getByRole('status').filter({ hasText: 'Вышло обновление приложения' });
    await expect(banner).toBeVisible();
    await expect(banner.getByRole('link', { name: 'Обновить' })).toHaveAttribute('href', '/downloads/ProcurementFinance.apk');
    await banner.getByRole('button', { name: 'Скрыть' }).click();
    await expect(banner).toHaveCount(0);
    await page.reload();
    await expect(page.getByText('Вышло обновление приложения')).toHaveCount(0);
    await page.goto('/dashboard?app=android&v=2');                 // новое приложение — плашки нет
    await expect(page.getByText('Вышло обновление приложения')).toHaveCount(0);
    await m.ctx.close();
  });
});
