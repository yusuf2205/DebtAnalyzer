import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { api, loginAs, openAccount } from '../helpers';

/** Снимок «лист бумаги на столе»: тёмный фон, светлый лист с «текстом» — края должны обрезаться сами. */
const photo = (w = 900, h = 1200) => sharp({ create: { width: w, height: h, channels: 3, background: '#3a3f45' } })
  .composite([{ input: { create: { width: Math.round(w * 0.7), height: Math.round(h * 0.75), channels: 3, background: '#f4f2ee' } }, left: Math.round(w * 0.15), top: Math.round(h * 0.12) }])
  .jpeg().toBuffer();

async function virtualFingerprint(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
}

/** Многостраничный скан, файл на телефон, вход по отпечатку, QR-код на служебной записке, утренняя сводка суперадмина. */
test.describe('Компьютер и телефон — документы и вход', () => {
  test('вход по отпечатку: включить на «Мои устройства» — войти без пароля; ключ можно удалить', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'finance');
    await virtualFingerprint(page);
    await page.goto('/devices');
    const box = page.getByRole('region', { name: 'Вход по отпечатку' });
    await box.getByRole('button', { name: '➕ Включить на этом устройстве' }).click();
    await expect(box.getByRole('status')).toContainText('теперь можно входить по отпечатку');
    await expect(box.getByRole('list', { name: 'Ключи входа' }).getByRole('listitem')).toHaveCount(1);

    await page.request.post('/api/auth/logout', { headers: { 'x-csrf-token': (await (await page.request.get('/api/auth/me')).json()).user.csrfToken } });
    await page.goto('/login');
    await page.getByRole('button', { name: '👆 Вход по отпечатку или Face ID' }).click();
    await expect(page).toHaveURL(/\/dashboard/);
    const me = await (await page.request.get('/api/auth/me')).json();
    expect(me.user.email).toBe('e2e-fin@example.test');

    await page.goto('/devices');
    page.once('dialog', (d) => d.accept());
    await box.getByRole('button', { name: /^Удалить вход по отпечатку/ }).click();
    const dlg = page.getByRole('dialog');
    if (await dlg.isVisible().catch(() => false)) await dlg.getByRole('button', { name: 'Удалить' }).click();
    await expect(box.getByRole('status')).toContainText('удалён');
    await expect(box.getByRole('list', { name: 'Ключи входа' })).toHaveCount(0);
    await ctx.close();
  });

  test('многостраничный скан: 2 снимка на телефоне (края обрезаны) — на компьютер приходит один PDF', async ({ browser }) => {
    const pc = await loginAs(browser, 'manager');
    const phone = await loginAs(browser, 'manager', { phone: true });
    await pc.page.goto('/upload');
    await pc.page.getByRole('button', { name: '📱 Сфотографировать телефоном' }).click();
    const dlg = pc.page.getByRole('dialog', { name: 'Сфотографировать телефоном' });
    const url = await dlg.getByRole('img', { name: 'QR-код для телефона' }).getAttribute('data-qr');

    await phone.page.goto(url!);
    const cam = phone.page.getByLabel('Снимок камерой');
    await cam.setInputFiles({ name: 'image.jpg', mimeType: 'image/jpeg', buffer: await photo() });
    const pages = phone.page.getByRole('list', { name: 'Страницы скана' });
    await expect(pages.getByRole('listitem')).toHaveCount(1);
    await expect(pages.getByRole('listitem').first()).toContainText('1 · ✂');   // фон вокруг листа обрезан
    await cam.setInputFiles({ name: 'image.jpg', mimeType: 'image/jpeg', buffer: await photo(1200, 900) });
    await expect(pages.getByRole('listitem')).toHaveCount(2);
    await phone.page.getByRole('button', { name: '📤 Отправить на компьютер — 2 стр. одним PDF' }).click();
    await expect(phone.page.getByRole('list', { name: 'Отправлено' })).toContainText(/✅ Скан .+\.pdf \(2 стр\.\) — на компьютере/);
    await expect(pages).toHaveCount(0);

    await expect(dlg.getByText('Получено с телефона: 1')).toBeVisible({ timeout: 15_000 });
    await dlg.getByRole('button', { name: 'Готово' }).click();
    await expect(pc.page.getByText(/📎 Скан .+\.pdf/)).toBeVisible();
    await pc.ctx.close(); await phone.ctx.close();
  });

  test('файл с компьютера на телефон: «Отправить файл» — на телефоне «Открыть» и «Переслать»', async ({ browser }) => {
    const pc = await loginAs(browser, 'manager');
    const menu = await openAccount(pc.page);
    await menu.getByRole('button', { name: 'Открыть на телефоне' }).click();
    const dlg = pc.page.getByRole('dialog', { name: 'Открыть на телефоне' });
    await dlg.getByLabel('Файл для телефона').setInputFiles({ name: 'Акт сверки TESTOV.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 TESTOV') });
    const sent = pc.page.getByRole('dialog', { name: 'Файл на телефон' });
    await expect(sent).toContainText('Акт сверки TESTOV.pdf');
    const url = await sent.getByRole('img', { name: 'QR-код файла' }).getAttribute('data-qr');
    expect(url).toContain('/link#');

    const phone = await loginAs(browser, 'manager', { phone: true });
    await phone.page.goto(url!);
    await expect(phone.page.getByRole('heading', { name: 'Файл с компьютера' })).toBeVisible();
    await expect(phone.page.getByText('Акт сверки TESTOV.pdf')).toBeVisible();
    const open = phone.page.getByRole('button', { name: '⬇ Открыть на телефоне' });
    await expect(open).toBeVisible();
    const dl = phone.page.waitForEvent('download');
    await open.click();
    expect((await dl).suggestedFilename()).toBe('Акт сверки TESTOV.pdf');
    await pc.ctx.close(); await phone.ctx.close();
  });

  test('QR-код на служебной записке: страница проверки — подлинная; изменённый код — предупреждение', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'manager');
    const a = await api(page);
    // своя записка: профиль для записок и записка на 10 % по договору менеджера
    const csrf = (await (await page.request.get('/api/auth/me')).json()).user.csrfToken as string;
    const prof = await a.get('/memos/profile');
    if (!prof.complete) expect((await page.request.put('/api/memos/profile', { data: { name: 'TESTOV Ivan', phone: '90 000 00 00', start: 'QT1001' }, headers: { 'x-csrf-token': csrf } })).ok()).toBe(true);
    const c = (await a.get('/contracts?pageSize=1')).items[0];
    const m = await a.post('/memos', { contractId: c.id, custom: '1%' });
    expect(m.ok(), await m.text()).toBe(true);
    const mb = await m.json();
    const list = [{ id: (mb.id ?? mb.memo?.id) as string, number: (mb.number ?? mb.memo?.number) as string }];
    const path = (await a.get(`/memos/${list[0]!.id}/check`)).path as string;
    await page.goto(path);
    await expect(page.getByRole('heading', { name: '✅ Подлинная служебная записка' })).toBeVisible();
    await expect(page.getByRole('heading', { name: new RegExp(`Записка ${list[0]!.number}`) })).toBeVisible();
    await page.goto(`${path.slice(0, -4)}zzzz`);
    await expect(page.getByRole('heading', { name: '⚠ Бланк не совпадает с системой' })).toBeVisible();
    await page.goto('/m/NO-SUCH-MEMO.abcdefghij');
    await expect(page.getByRole('heading', { name: '❌ Записка не найдена' })).toBeVisible();
    await ctx.close();
  });

  test('утренняя сводка — суперадмину: «Прислать сейчас» в колокольчике', async ({ browser }) => {
    const { ctx, page } = await loginAs(browser, 'admin');
    await page.getByRole('button', { name: /^Уведомления/ }).first().click();
    const bell = page.getByRole('dialog', { name: 'Уведомления' });
    await bell.getByRole('button', { name: '☀️ Прислать сейчас' }).click();
    await expect(bell.getByRole('status')).toContainText('Сводка отправлена');
    await expect(bell.getByText(/☀️ Сводка на/).first()).toBeVisible();
    await ctx.close();
    const fin = await loginAs(browser, 'finance');
    await fin.page.getByRole('button', { name: /^Уведомления/ }).first().click();
    await expect(fin.page.getByRole('dialog', { name: 'Уведомления' }).getByRole('button', { name: '☀️ Прислать сейчас' })).toHaveCount(0);
    await fin.ctx.close();
  });
});
