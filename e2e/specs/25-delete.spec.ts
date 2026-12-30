import { expect, test } from '@playwright/test';
import { api, loginAs } from '../helpers';

const uniq = () => Math.random().toString(36).slice(2, 8);

test.describe('Удаление: договоры и пользователи', () => {
  test('админ удаляет выбранные договоры из списка; договор с платежом не удаляется — причина показана', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'admin');
    const a = await api(page);
    const tag = `E2E-DEL ${uniq()}`;
    const s = await (await a.post('/suppliers', { name: tag })).json();
    const mk = async (no: string) => (await (await a.post('/contracts', { supplierId: s.id, number: no, amount: '1000000', currency: 'UZS', openingPaid: '0' })).json()).id as string;
    await mk(`${tag}-1`); const paid = await mk(`${tag}-2`);
    expect((await a.post('/payments', { contractId: paid, paymentDate: '2026-12-01', amount: '100', idempotencyKey: crypto.randomUUID() })).status()).toBe(201);

    await page.goto(`/contracts?q=${encodeURIComponent(tag)}`);
    await expect(page.getByText(`${tag}-1`)).toBeVisible();
    await page.getByLabel('Выбрать все договоры на странице').check();
    await page.getByRole('toolbar', { name: 'Действия над выбранными договорами' }).getByRole('button', { name: 'Удалить' }).click();
    const ask = page.getByRole('dialog', { name: /Удалить выбранные договоры \(2\) безвозвратно/ });
    await ask.locator('.dlg-actions button').last().click();
    const why = page.getByRole('alertdialog', { name: /Не удалены \(1\)/ });   // договор с платежом — причина
    await expect(why).toContainText(`${tag}-2`);
    await expect(why).toContainText('есть платежи');
    await why.locator('.dlg-actions button').last().click();
    await expect(page.getByText('Удалено договоров: 1')).toBeVisible();
    await expect(page.getByText(`${tag}-1`)).toHaveCount(0);
    await expect(page.getByText(`${tag}-2`).first()).toBeVisible();
    await ctx.close();
  });

  test('админ удаляет пользователя и передаёт его договоры другому; удалённый не входит и пропадает из списка', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'admin');
    const a = await api(page);
    const id = uniq();
    const email = `e2e-del-${id}@example.test`;
    const u = await (await a.post('/users', { email, name: `E2E Удаляемый ${id}`, role: 'MANAGER', password: 'E2eDeletePassw0rd!1' })).json();
    const heir = await (await a.post('/users', { email: `e2e-heir-${id}@example.test`, name: `E2E Преемник ${id}`, role: 'MANAGER', password: 'E2eDeletePassw0rd!1' })).json();
    const s = await (await a.post('/suppliers', { name: `E2E-UDEL ${id}` })).json();
    const c = await (await a.post('/contracts', { supplierId: s.id, number: `UDEL-${id}`, amount: '1000', currency: 'UZS', openingPaid: '0' })).json();
    expect((await a.post('/contracts/bulk', { action: 'owner', ids: [c.id], ownerId: u.id })).status()).toBe(201);

    await page.goto('/users');
    const row = page.getByRole('row').filter({ hasText: email });
    await row.getByRole('button', { name: 'Удалить' }).click();
    const dlg = page.getByRole('dialog', { name: `Удалить пользователя E2E Удаляемый ${id}?` });
    await expect(dlg).toContainText('Его договоры (1) передать сотруднику');
    await dlg.getByLabel('Кому передать договоры').selectOption(heir.id);
    await dlg.getByRole('button', { name: 'Удалить пользователя' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText: email })).toHaveCount(0);
    expect((await a.get(`/contracts/${c.id}`)).createdBy?.id).toBe(heir.id);
    const login = await page.request.post('/api/auth/login', { data: { email, password: 'E2eDeletePassw0rd!1' } });
    expect(login.status()).toBe(401);
    await ctx.close();
  });
});
