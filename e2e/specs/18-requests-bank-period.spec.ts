import ExcelJS from 'exceljs';
import { expect, test } from '@playwright/test';
import { api, loginAs, answerDialogs } from '../helpers';

const today = new Date().toISOString().slice(0, 10);
const uniq = () => Math.random().toString(36).slice(2, 8);

/** Договор через API (менеджер). */
async function contract(page: import('@playwright/test').Page, supplier: string, number: string, currency = 'UZS') {
  const a = await api(page);
  const s = await (await a.post('/suppliers', { name: supplier })).json();
  return (await (await a.post('/contracts', { supplierId: s.id, number, amount: '5000000', currency, openingPaid: '0' })).json()).id as string;
}

test.describe('Заявки на оплату, сверка с банком, закрытие месяца, «Система»', () => {
  test('менеджер создаёт заявку → финансист согласует в календаре → «Оплачено»', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    const sup = `E2E-REQ ${uniq()}`, no = `REQ-${uniq()}`;
    await contract(m.page, sup, no);
    await m.page.goto('/payment-requests');
    await expect(m.page.getByRole('heading', { name: 'Заявки на оплату' })).toBeVisible();
    await m.page.getByRole('button', { name: '+ Заявка' }).click();
    const dlg = m.page.getByRole('dialog', { name: 'Новая заявка на оплату' });
    await dlg.getByLabel('Поиск договора').fill(no);
    await dlg.getByRole('button', { name: new RegExp(no) }).click();
    await dlg.getByPlaceholder('0', { exact: true }).fill('125000');
    await expect(dlg.getByPlaceholder('0', { exact: true })).toHaveValue('125 000');
    await dlg.getByRole('button', { name: 'Отправить на согласование' }).click();
    await expect(dlg).toHaveCount(0);
    const row = m.page.getByRole('listitem').filter({ hasText: no });
    await expect(row).toContainText('на согласовании');
    await expect(row.getByRole('button', { name: 'Согласовать' })).toHaveCount(0);   // своё не согласовать (и нет права)
    await m.ctx.close();

    const f = await loginAs(browser, 'finance');
    await answerDialogs(f.page, 'п/п 15');
    await f.page.goto('/payment-requests');
    const r2 = f.page.getByRole('listitem').filter({ hasText: no });
    await r2.getByRole('button', { name: 'Согласовать' }).click();
    await expect(r2).toContainText('согласована');
    await expect(f.page.getByText('Согласовано к оплате (30 дн.)').locator('..')).toContainText('UZS');
    await r2.getByRole('button', { name: 'Оплачено' }).click();
    await expect(f.page.getByRole('listitem').filter({ hasText: no })).toHaveCount(0);   // оплаченная уходит из календаря
    await f.ctx.close();
  });

  test('выписка банка: списание без учёта → «Создать платёж»; закрытие месяца видно на «Платежах»', async ({ browser }) => {
    const f = await loginAs(browser, 'finance');
    await answerDialogs(f.page, 'налог');
    const sup = `E2E-BANK ${uniq()} MCHJ`, no = `B-${uniq()}`;
    const m = await loginAs(browser, 'manager');
    await contract(m.page, sup, no);
    await m.ctx.close();
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Выписка');
    ws.addRow(['Дата', '№ док.', 'Получатель', 'Назначение платежа', 'Дебет', 'Кредит']);
    ws.addRow([today.split('-').reverse().join('.'), '9001', sup, `Оплата по договору ${no}`, 333000, '']);
    ws.addRow([today.split('-').reverse().join('.'), '9002', 'Налоговая', 'НДС', 1200, '']);
    await f.page.goto('/bank');
    await expect(f.page.getByRole('heading', { name: 'Сверка с банком' })).toBeVisible();
    await f.page.getByLabel('Файл выписки').setInputFiles({ name: `vyp-${uniq()}.xlsx`, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(await wb.xlsx.writeBuffer()) });
    await expect(f.page.getByText(/Загружено списаний: 2/)).toBeVisible();
    const line = f.page.getByRole('listitem').filter({ hasText: '№ 9001' });
    await expect(line).toContainText('нет в учёте');
    await expect(line).toContainText(no);
    await line.getByRole('button', { name: 'Создать платёж' }).click();
    await f.page.getByRole('button', { name: /^Все/ }).click();
    await expect(f.page.getByRole('listitem').filter({ hasText: '№ 9001' })).toContainText('создан платёж');
    const tax = f.page.getByRole('listitem').filter({ hasText: '№ 9002' });
    await tax.getByRole('button', { name: 'Не про договоры' }).click();
    await expect(f.page.getByRole('listitem').filter({ hasText: '№ 9002' })).toContainText('не про договоры');

    await f.page.goto('/payments');
    await expect(f.page.getByText('Закрытие месяца:')).toBeVisible();
    await f.page.getByRole('button', { name: 'закрыть / открыть месяц' }).click();
    await expect(f.page.getByRole('button', { name: 'закрыть по этот месяц' }).first()).toBeVisible();
    await f.ctx.close();
  });

  test('«Система»: копии в Google Drive, внешний сторож, обновление; Google — инструкция настройки входа', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'admin');
    await page.goto('/system');
    await expect(page.getByRole('heading', { name: 'Копия вне NAS: Google Drive' })).toBeVisible();
    await expect(page.getByText(/Нужно подключение Google с доступом к Drive/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Внешний сторож' })).toBeVisible();
    await page.getByLabel('Адрес внешнего сторожа').fill('http://not-https.example');
    await page.getByRole('button', { name: 'Сохранить и проверить' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'https' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Обновление приложения' })).toBeVisible();
    await page.goto('/google');
    await expect(page.getByText(/Вход через Google не настроен на сервере/)).toBeVisible();
    await expect(page.getByText(/Google Drive API/)).toBeVisible();
    await ctx.close();
  });
});
