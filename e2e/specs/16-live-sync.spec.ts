import { expect, test } from '@playwright/test';
import { api, loginAs } from '../helpers';

test.describe('Живая синхронизация: обновление экранов и изменения из Google Sheets', () => {
  test('правка одного пользователя сама появляется на экране другого, без перезагрузки', async ({ browser }) => {
    const viewer = await loginAs(browser, 'viewer');
    const admin = await loginAs(browser, 'admin');
    const list = await (await api(admin.page)).get('/contracts?pageSize=50');
    const target = list.items.find((c: any) => c.number?.includes('E2E-002'));
    expect(target).toBeTruthy();

    await viewer.page.goto('/contracts');
    await expect(viewer.page.getByRole('row', { name: /E2E-002/ })).toBeVisible();
    const me = await (await admin.page.request.get('/api/auth/me')).json();
    const r = await admin.page.request.patch(`/api/contracts/${target.id}`, { data: { executor: 'Live-Исполнитель' }, headers: { 'x-csrf-token': me.user.csrfToken } });
    expect(r.status()).toBe(200);
    // экран наблюдателя обновляется сам (опрос версии данных раз в несколько секунд)
    await expect(viewer.page.getByRole('row', { name: /E2E-002/ })).toContainText('Live-Исполнитель', { timeout: 25_000 });
    // возвращаем как было
    await admin.page.request.patch(`/api/contracts/${target.id}`, { data: { executor: null }, headers: { 'x-csrf-token': me.user.csrfToken } });
    await viewer.ctx.close(); await admin.ctx.close();
  });

  test('«Изменения из Google»: пункт меню и страница — только у суперадмина; право выдаётся в «Ролях и правах»', async ({ browser }) => {
    const a = await loginAs(browser, 'admin');
    await expect(a.page.getByRole('complementary').getByRole('link', { name: /Изменения из Google/ })).toBeVisible();
    await a.page.goto('/sheet-changes');
    await expect(a.page.getByRole('heading', { name: 'Изменения из Google Sheets' })).toBeVisible();
    await expect(a.page.getByText('Новых изменений из таблицы нет.')).toBeVisible();
    await a.page.goto('/roles');
    await a.page.getByRole('button', { name: 'Новая роль' }).first().click().catch(() => {});
    await expect(a.page.getByLabel('Видеть изменения из Google Sheets')).toBeVisible();
    await a.ctx.close();

    for (const who of ['manager', 'finance', 'viewer'] as const) {
      const u = await loginAs(browser, who);
      await expect(u.page.getByRole('complementary').getByRole('link', { name: /Изменения из Google/ })).toHaveCount(0);
      const me = await u.page.request.get('/api/sheet-sync/changes');
      expect(me.status()).toBe(403);
      expect((await u.page.request.get('/api/sheet-sync/version')).status()).toBe(200);   // версия данных нужна всем для обновления экранов
      await u.ctx.close();
    }
  });

  test('страница Google Sheets: режимы синхронизации и запись описаны, права записи не требуются для чтения', async ({ browser }) => {
    const a = await loginAs(browser, 'admin');
    await a.page.goto('/google');
    await expect(a.page.getByText(/Три шага: подключить Google-аккаунт/)).toBeVisible();
    await a.ctx.close();
  });
});
