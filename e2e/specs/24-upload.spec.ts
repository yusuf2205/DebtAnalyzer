import { expect, test } from '@playwright/test';
import JSZip from 'jszip';
import { api, loginAs } from '../helpers';

async function specDocx(number: string) {
  const zip = new JSZip();
  const p = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
  zip.file('word/document.xml', `<w:document><w:body>${p('ПРИЛОЖЕНИЕ № 1.')}${p(`к Договору поставки № ${number} от «23» декабря 2026 г.`)}${p('СПЕЦИФИКАЦИЯ ТОВАРА, подлежащего поставке:')}` +
    `${p('1')}${p('Блоки из пенопласта')}${p('3 740 400,02')}${p('Итого с НДС: 3 740 400,02 (три миллиона семьсот сорок тысяч четыреста сумов 02 тийин).')}` +
    `${p('ПОСТАВЩИК: ООО "E2E UPLOAD" ИНН 399000555')}</w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test.describe('Загрузить договор (как в Telegram, но на сайте)', () => {
  test('менеджер загружает спецификацию: данные читаются до тийинов, поправляет проект и создаёт договор; он виден в его списке', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    const page = m.page;
    await page.goto('/contracts');
    await page.getByRole('link', { name: '📄 Загрузить файлом' }).click();
    await expect(page.getByRole('heading', { name: 'Загрузить договор' })).toBeVisible();
    await expect(page.getByRole('complementary').getByRole('link', { name: 'Загрузить договор' })).toBeVisible();
    const no = `У ${100 + Math.floor(Math.random() * 900)}`;
    await page.getByLabel('Файлы договоров').setInputFiles({ name: `Спецификация ${no}.docx`, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: await specDocx(no) });
    await expect(page.getByLabel('Номер договора *')).toHaveValue(no);
    await expect(page.getByLabel('Сумма договора *')).toHaveValue('3740400.02');
    await expect(page.getByLabel('Спецификация № (если это спецификация)')).toHaveValue('1');
    await expect(page.getByLabel('Валюта *')).toHaveValue('UZS');
    await expect(page.getByText(/Сумма: 3\s740\s400,02/)).toBeVisible();
    await page.getByLabel('№ заказа / проект').fill('Завод (Упаковка)');
    await page.getByLabel('Исполнитель (ответственный)').fill('E2E Исполнитель');
    await page.getByRole('button', { name: '➕ Создать договор' }).click();
    await expect(page.getByText('✅ Договор создан в реестре')).toBeVisible();
    const link = page.getByRole('link', { name: new RegExp(`Спецификация №1.*${no}`) });
    await expect(link).toBeVisible();

    const a = await api(page);
    const list = await a.get(`/contracts?q=${encodeURIComponent(no)}`);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ amount: '3740400.02', currency: 'UZS', project: 'Завод (Упаковка)', executor: 'E2E Исполнитель' });

    // тот же файл ещё раз — предлагается прикрепить к найденному договору, а не создавать дубль
    await page.getByLabel('Файлы договоров').setInputFiles({ name: `copy.docx`, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: await specDocx(no) });
    await expect(page.getByText('Этот договор уже есть в реестре — прикрепите файл к нему:')).toBeVisible();
    await page.getByRole('button', { name: /📎 Прикрепить к №/ }).click();
    await expect(page.getByText('✅ Файл прикреплён к договору')).toBeVisible();
    await m.ctx.close();
  });
});
