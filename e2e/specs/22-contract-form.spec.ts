import { expect, test } from '@playwright/test';
import { api, loginAs } from '../helpers';

const uniq = () => Math.random().toString(36).slice(2, 8);

test.describe('Форма договора, фильтр «оплачено/долг», обзор задолженности', () => {
  test('новый договор по названию контрагента и номеру с датой; правка с планом по неделям; фильтр; обзор на главной', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    const tag = uniq().toUpperCase();
    await m.page.goto('/contracts');
    await m.page.getByRole('button', { name: '＋ Добавить договор' }).click();
    const dlg = m.page.getByRole('dialog', { name: 'Новый договор' });
    await dlg.getByLabel('Проект').fill(`E2E-FORM ${tag}`);
    await dlg.getByLabel('Номер контракта').fill(`Договор №16-${tag} от 04.08.2026`);
    await dlg.getByLabel('Контрагент').fill(`"VODIY ${tag}" MCHJ`);
    await expect(dlg.getByText('Новый контрагент будет создан с этим названием')).toBeVisible();
    await dlg.getByLabel('Наименование товара').fill('Счетчик');
    await dlg.getByLabel('Сумма').fill('1358432000');
    await dlg.getByLabel('Оплачено').fill('703764800');
    await dlg.getByLabel('Валюта').selectOption('UZS');
    await dlg.getByRole('button', { name: 'Создать' }).click();
    await expect(dlg).toHaveCount(0);
    const peek = m.page.getByRole('dialog', { name: 'Краткая карточка договора' });
    await expect(peek.getByRole('heading', { name: new RegExp(`16-${tag}`) })).toBeVisible();

    // Правка: остаток считается сразу, план по неделям сохраняется
    await peek.getByRole('button', { name: 'Редактировать' }).click();
    const ed = m.page.getByRole('dialog', { name: 'Редактирование договора' });
    await expect(ed.getByText('654 667 200')).toBeVisible();
    await expect(ed.getByText(/График платежей по неделям \(Август/)).toBeVisible();   // с месяца договора, а не с июня
    await expect(ed.getByLabel(/^Июль( 2026)? W1$/)).toHaveCount(0);
    await ed.getByLabel(/^Август( 2026)? W1$/).fill('203764800');
    await ed.getByLabel(/^Октябрь( 2026)? W1$/).fill('450902400');
    await ed.getByLabel('Исполнитель').fill('Юсуф');
    await ed.getByRole('button', { name: 'Сохранить' }).click();
    await expect(ed).toHaveCount(0);
    const a = await api(m.page);
    const c = (await a.get(`/contracts?q=${tag}`)).items[0];
    expect(c).toMatchObject({ contractDate: '2026-08-04', executor: 'Юсуф', planCount: 2, debt: '654667200.00' });

    // Фильтр «Все / Оплачено полностью / Частичная оплата / Долг»
    await m.page.getByPlaceholder(/Поиск: номер/).fill(tag);
    await m.page.getByRole('group', { name: 'Оплата договоров' }).getByRole('button', { name: 'Оплачено полностью' }).click();
    await expect(m.page.getByRole('row').filter({ hasText: `16-${tag}` })).toHaveCount(0);
    await m.page.getByRole('group', { name: 'Оплата договоров' }).getByRole('button', { name: 'Частичная оплата / Долг' }).click();
    await expect(m.page.getByRole('row').filter({ hasText: `16-${tag}` })).toHaveCount(1);
    await expect(m.page.getByRole('group', { name: 'Оплата договоров' }).getByRole('button', { name: /^Все \(\d+\)$/ })).toBeVisible();

    // Главная: обзор задолженности в USD и таблица договоров с долгом
    await m.page.goto('/dashboard');
    // Главное — вверху: плитки и «Требуют внимания» над приветствием; обзор в USD свёрнут, пока его не откроют (выбор запоминается)
    const y = async (l: import('@playwright/test').Locator) => (await l.boundingBox())!.y;
    expect(await y(m.page.getByText('Текущая задолженность').first())).toBeLessThan(await y(m.page.getByRole('heading', { level: 1 })));
    const ov = m.page.getByRole('region', { name: 'Обзор задолженности' });
    await expect(ov).toHaveCount(0);
    await m.page.getByText('Обзор задолженности в USD и договоры с долгом').click();
    await expect(ov.getByText('ИТОГОВАЯ ЗАДОЛЖЕННОСТЬ (В ПЕРЕСЧЁТЕ НА USD)')).toBeVisible();
    await ov.getByLabel('Поиск договоров с долгом').fill(tag);
    const row = ov.getByRole('row').filter({ hasText: `VODIY ${tag}` });
    await expect(row).toContainText('2 плат.');
    await expect(row).toContainText('654 667 200');
    await m.ctx.close();
  });

  test('технические настройки скрыты от сотрудников: нет «Google Sheets» в меню и названий ключей сервера', async ({ browser }) => {
    const m = await loginAs(browser, 'manager');
    await m.page.goto('/memos');
    await expect(m.page.getByRole('heading', { name: 'Telegram-бот документов' })).toBeVisible();
    await expect(m.page.getByText(/DOC_BOT_TOKEN|ANTHROPIC_API_KEY|RUNBOOK/)).toHaveCount(0);
    await expect(m.page.getByRole('navigation', { name: 'Разделы' }).getByRole('link', { name: 'Google Sheets' })).toHaveCount(0);
    await m.page.goto('/google');
    await expect(m.page.getByText('Подключение таблиц и Google Drive настраивает администратор.')).toBeVisible();
    await expect(m.page.getByRole('button', { name: 'Проверить доступ' })).toHaveCount(0);
    await m.ctx.close();

    const a = await loginAs(browser, 'admin');
    await a.page.goto('/google');
    await expect(a.page.getByRole('heading', { name: /Google-аккаунт/ })).toBeVisible();
    await expect(a.page.getByRole('heading', { name: '2. Добавить таблицу' })).toBeVisible();
    await expect(a.page.getByRole('navigation', { name: 'Разделы' }).getByRole('link', { name: 'Google Sheets' })).toBeVisible();
    await a.ctx.close();
  });
});
