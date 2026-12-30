import { expect, test } from '@playwright/test';
import { api, loginAs } from '../helpers';

const uniq = () => Math.random().toString(36).slice(2, 8);

test('карточка контрагента → «Служебная записка на оплату»: договоры с долгом в одну записку, PDF сразу в окне, печать', async ({ browser }) => {
  const { ctx, page } = await loginAs(browser, 'manager');
  const a = await api(page);
  const name = `E2E-SMEMO ${uniq()} MCHJ`;
  const s = await (await a.post('/suppliers', { name })).json();
  const n1 = `SM-${uniq()}`, n2 = `SM-${uniq()}`;
  await a.post('/contracts', { supplierId: s.id, number: n1, amount: '1000000', currency: 'UZS', openingPaid: '0' });
  await a.post('/contracts', { supplierId: s.id, number: n2, amount: '500000', currency: 'UZS', openingPaid: '0' });

  await page.goto('/suppliers');
  await page.getByLabel('Поиск контрагентов').fill(name);
  await page.getByRole('link', { name }).click();
  const peek = page.getByRole('dialog', { name: 'Краткая карточка контрагента' });
  await peek.getByRole('button', { name: '📝 Служебная записка на оплату' }).click();
  const dlg = page.getByRole('dialog', { name: `Служебная записка на оплату — ${name}` });
  // первая записка сотрудника — один раз ФИО, телефон и номер серии
  await expect(dlg.getByLabel('ФИО для записок').or(dlg.getByText(/Ответственный:/))).toBeVisible();
  if (await dlg.getByLabel('ФИО для записок').isVisible()) {
    await dlg.getByLabel('ФИО для записок').fill('Менеджер Е2Е');
    await dlg.getByLabel('Рабочий телефон').fill('90 111 22 33');
    await dlg.getByLabel('Номер следующей записки').fill('E2E-500');
    await dlg.getByRole('button', { name: 'Сохранить' }).click();
  }
  await expect(dlg.getByLabel(`Сумма по договору ${n1}`)).toBeVisible();
  await expect(dlg.getByLabel(`Сумма по договору ${n2}`)).toBeVisible();
  await dlg.getByLabel(`Сумма по договору ${n2}`).selectOption('custom');
  await dlg.getByLabel(`Своя сумма по договору ${n2}`).fill('30%');
  await dlg.getByRole('button', { name: 'Создать записку (2) и открыть для печати' }).click();

  const done = page.getByRole('dialog', { name: /^Служебная записка E2E-\d+$/ });
  await expect(done.getByRole('status')).toContainText('создана');
  await expect(done.locator('iframe')).toHaveAttribute('src', /^blob:/);
  await expect(done.getByRole('button', { name: '🖨 Печать' })).toBeEnabled();
  if (process.env.E2E_SHOTS) { await page.waitForTimeout(1500); await page.screenshot({ path: `${process.env.E2E_SHOTS}/supplier-memo.png` }); }
  const memoNo = (await done.getByRole('heading').first().textContent())!.replace('Служебная записка ', '').trim();
  const memos = await a.get('/memos');
  const m = (memos.items ?? memos).find((x: any) => x.number === memoNo);
  expect(m.contract.number).toBe(n1);
  expect(m.lines).toHaveLength(1);
  expect(m.lines[0]).toMatchObject({ contract: { number: n2 }, amount: '150000.00' });
  await done.getByRole('button', { name: 'Готово' }).click();
  await expect(done).toHaveCount(0);
  await ctx.close();
});
