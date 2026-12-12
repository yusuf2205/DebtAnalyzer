import { devices, expect, test } from '@playwright/test';
import JSZip from 'jszip';
import { api, loginAs } from '../helpers';

const uniq = () => Math.random().toString(36).slice(2, 8);

async function contractDocx(number: string) {
  const zip = new JSZip();
  zip.file('word/document.xml', `<w:document><w:body><w:p><w:r><w:t>ДОГОВОР ПОСТАВКИ № ${number}</w:t></w:r></w:p><w:p><w:r><w:t>от 01.12.2026 ООО "E2E FILE" ИНН 399000333</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>Общая сумма договора составляет 1 000 000 сум.</w:t></w:r></w:p><w:p><w:r><w:t>Порядок оплаты: 30% предоплата, оставшиеся 70% оплаты после поставки.</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test.describe('Мгновенные обновления, договор из файла, товары контрагентов, установка', () => {
  test('правка появляется на другом экране через поток событий (опрос версии отключён)', async ({ browser }) => {
    const viewer = await loginAs(browser, 'viewer');
    const admin = await loginAs(browser, 'admin');
    const a = await api(admin.page);
    const s = await (await a.post('/suppliers', { name: `E2E-LIVE ${uniq()}` })).json();
    const no = `LIVE-${uniq()}`;
    const c = await (await a.post('/contracts', { supplierId: s.id, number: no, amount: '1000', currency: 'UZS', openingPaid: '0' })).json();

    await viewer.page.route('**/api/sheet-sync/version', (r) => r.abort());   // обновить экран может только поток
    await viewer.page.goto(`/contracts/${c.id}`);
    await expect(viewer.page.getByRole('heading', { name: no })).toBeVisible();
    await viewer.page.waitForTimeout(1500);   // поток подключился и получил текущую версию
    const me = await (await admin.page.request.get('/api/auth/me')).json();
    const t0 = Date.now();
    expect((await admin.page.request.patch(`/api/contracts/${c.id}`, { data: { goods: 'Мгновенно' }, headers: { 'x-csrf-token': me.user.csrfToken } })).status()).toBe(200);
    await expect(viewer.page.getByText('Мгновенно').first()).toBeVisible({ timeout: 6000 });
    expect(Date.now() - t0).toBeLessThan(6000);
    await viewer.ctx.close(); await admin.ctx.close();
  });

  test('со страницы договора: записка из файла договора — файл в «Документах», график из файла', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    const a = await api(m.page);
    const s = await (await a.post('/suppliers', { name: `E2E-FILE ${uniq()}` })).json();
    const no = `FILE-${uniq()}`;
    const c = await (await a.post('/contracts', { supplierId: s.id, number: no, amount: '1000000', currency: 'UZS', openingPaid: '0' })).json();

    await m.page.goto(`/contracts/${c.id}`);
    await expect(m.page.getByRole('heading', { name: 'Документы (0)' })).toBeVisible();
    await m.page.getByRole('link', { name: 'Служебная записка' }).click();
    const dlg = m.page.getByRole('dialog', { name: 'Новая служебная записка' });
    await expect(dlg.getByText('Остаток к оплате:')).toBeVisible();
    await dlg.getByLabel('Файл договора').setInputFiles({ name: `Договор ${no}.docx`, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: await contractDocx(no) });
    await expect(dlg.getByText(`Файл прикреплён к договору №${no}`)).toBeVisible();
    await expect(dlg.getByText(/График: 30 % предоплата → 70 %/)).toBeVisible();
    await expect(dlg.getByLabel('ФИО для записок').or(dlg.getByText(/Ответственный:/))).toBeVisible();   // данные загрузились
    if (await dlg.getByLabel('ФИО для записок').isVisible()) {
      await dlg.getByLabel('ФИО для записок').fill('Менеджер Е2Е');
      await dlg.getByLabel('Рабочий телефон').fill('90 111 22 33');
      await dlg.getByLabel('Номер следующей записки').fill('E2E-500');
      await dlg.getByRole('button', { name: 'Сохранить' }).click();
    }
    await dlg.getByRole('button', { name: /30 %.*300\s000/ }).click();
    await expect(dlg).toHaveCount(0);
    await expect(m.page.getByRole('status')).toContainText(/Записка E2E-\d+ создана/);

    await m.page.goto(`/contracts/${c.id}`);
    await expect(m.page.getByRole('heading', { name: 'Документы (1)' })).toBeVisible();
    await expect(m.page.getByRole('link', { name: `Договор ${no}.docx` })).toBeVisible();
    await m.ctx.close();
  });

  test('контрагенты: «что продаёт» видно в списке, поиск «краской» находит продавца краски', async ({ browser }) => {
    const ad = await loginAs(browser, 'admin');
    const a = await api(ad.page);
    const tag = uniq();
    const s = await (await a.post('/suppliers', { name: `E2E-PAINT ${tag}` })).json();
    await ad.page.goto(`/suppliers/${s.id}`);
    await ad.page.getByRole('button', { name: 'Изменить' }).click();
    await ad.page.getByLabel(/Что продаёт/).fill(`Краска ${tag}, грунтовка`);
    await ad.page.getByRole('button', { name: 'Сохранить' }).click();
    await expect(ad.page.getByLabel('Что продаёт')).toContainText(`Краска ${tag}`);

    await ad.page.goto('/suppliers');
    await ad.page.getByPlaceholder(/товар/).fill(`краской ${tag}`);
    const row = ad.page.getByRole('row').filter({ hasText: `E2E-PAINT ${tag}` });
    await expect(row).toBeVisible();
    await expect(row).toContainText(`Краска ${tag} · грунтовка`);
    await expect(ad.page.getByRole('row').filter({ hasText: 'E2E-' }).filter({ hasNotText: tag })).toHaveCount(0);
    await ad.ctx.close();
  });

  test('установка: на Android кнопка сама скачивает APK', async ({ browser }) => {
    const ctx = await browser.newContext({ ...devices['Pixel 7'], acceptDownloads: true });
    const page = await ctx.newPage();
    await page.goto('/install');
    const dl = page.waitForEvent('download');
    await page.getByRole('button', { name: /Установить на это устройство — Android/ }).click();
    expect((await dl).suggestedFilename()).toBe('ProcurementFinance.apk');
    await expect(page.getByText('Скачивание началось')).toBeVisible();
    await ctx.close();
  });
});
