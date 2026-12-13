import { expect, test, webkit, type Browser, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { USERS, api } from '../helpers';

/**
 * Телефон (как iPhone в браузере Telegram/Safari): страница не должна быть шире экрана. Если хоть один элемент
 * вылезает вправо, мобильный браузер уменьшает весь сайт, и он занимает половину экрана. Широкие таблицы
 * прокручиваются внутри своей рамки — это допустимо; вылезать за экран не должно ничего.
 */
const W = 390;
const PAGES = ['/dashboard', '/contracts', '/suppliers', '/payments', '/payment-requests', '/calendar', '/memos', '/fx', '/reports',
  '/data-quality', '/sheet-changes', '/imports', '/reconciliation', '/bank', '/users', '/roles', '/system', '/notifications', '/google'];

/** Элементы, правый край которых за экраном и которые не спрятаны в прокручиваемой рамке. */
async function overflow(page: Page) {
  return page.evaluate((w) => {
    const out: string[] = [];
    const clipped = (el: Element) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (/(auto|scroll|hidden|clip)/.test(s.overflowX) && p.getBoundingClientRect().right <= w + 1) return true;
      }
      return false;
    };
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.right <= w + 1) continue;
      if (getComputedStyle(el).position === 'fixed') continue;   // нижняя панель и меню тянутся за шириной страницы — не причина
      if (clipped(el)) continue;
      // только «корень» проблемы: родитель сам по ширине влезает
      const par = el.parentElement;
      if (par && par !== document.body && par.getBoundingClientRect().right > w + 1 && !clipped(par) && getComputedStyle(par).position !== 'fixed') continue;
      const cls = typeof el.className === 'string' ? el.className.split(/\s+/).slice(0, 4).join('.') : '';
      out.push(`${el.tagName.toLowerCase()}${cls ? '.' + cls : ''} right=${Math.round(r.right)} «${(el.textContent ?? '').trim().slice(0, 40)}»`);
    }
    // карточки-строки таблиц на телефоне: значение не должно вылезать за карточку (его обрежет рамка — не видно конца)
    for (const td of Array.from(document.querySelectorAll('.tbl:not(.tbl-keep) td'))) {
      const tr = td.closest('tr')!.getBoundingClientRect();
      if (tr.width === 0 || getComputedStyle(td).display === 'none') continue;
      for (const el of [td, ...Array.from(td.querySelectorAll('*'))]) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > tr.right + 1) { out.push(`карточка: ${el.tagName.toLowerCase()} right=${Math.round(r.right)} > ${Math.round(tr.right)} «${(el.textContent ?? '').trim().slice(0, 40)}»`); break; }
      }
    }
    return { scrollWidth: document.documentElement.scrollWidth, scale: window.visualViewport?.scale ?? 1, items: out.slice(0, 8) };
  }, W);
}

/** Вход на «телефоне»; seed — один раз завести данные. */
async function phone(browser: Browser) {
  const ctx = await browser.newContext({ baseURL: 'http://localhost:3100', locale: 'ru-RU', viewport: { width: W, height: 844 }, isMobile: browser.browserType().name() !== 'firefox', hasTouch: true, deviceScaleFactor: 3, reducedMotion: 'reduce' });
  // WebKit, в отличие от Chrome, применяет upgrade-insecure-requests и к http://localhost — в локальном стенде убираем его
  if (browser.browserType().name() === 'webkit') {
    await ctx.route('**/*', async (route) => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const r = await route.fetch();
      const h = { ...r.headers() };
      if (h['content-security-policy']) h['content-security-policy'] = h['content-security-policy'].replace(/;?\s*upgrade-insecure-requests/, '');
      await route.fulfill({ response: r, headers: h });
    });
  }
  const page = await ctx.newPage();
  await page.goto('/login');
  await page.waitForLoadState('networkidle');   // поле, заполненное до «оживления» страницы, сбрасывается
  await page.getByLabel('Email').fill(USERS.admin.email);
  await page.getByLabel('Пароль').fill(USERS.admin.password);
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(page).toHaveURL(/\/dashboard/);
  return { ctx, page };
}

async function check(page: Page, shots?: string) {
  const bad: string[] = [];
  for (const path of PAGES) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expect(page.getByText(/^Загрузка(…|\.\.\.)?$/)).toHaveCount(0, { timeout: 20_000 });   // проверяем страницу с данными, а не заставку
    await page.waitForTimeout(300);
    const o = await overflow(page);
    if (o.scrollWidth > W + 1 || o.items.length) bad.push(`${path}: ширина ${o.scrollWidth}, масштаб ${o.scale}\n    ${o.items.join('\n    ')}`);
    if (shots && path === '/dashboard') await page.screenshot({ path: `${shots}-dashboard.png`, fullPage: true });
  }
  return bad;
}

test('телефон: ни одна страница не шире экрана (сайт не «уменьшается» до половины экрана) — Chrome/Android и Safari/iPhone', async ({ browser }) => {
  const { ctx, page } = await phone(browser);
  // Данные «как в жизни»: длинные названия и номера, все валюты, частичные оплаты
  const a = await api(page);
  const sup = await (await a.post('/suppliers', { name: `ООО «ОЧЕНЬ ДЛИННОЕ НАЗВАНИЕ ПОСТАВЩИКА МЕТАЛЛОКОНСТРУКЦИЙ И ПРОКАТА ${Date.now()}»` })).json();
  // слитные длинные названия, как бывают в реестре (без пробелов — не переносятся сами)
  const sup2 = await (await a.post('/suppliers', { name: `"ProEnergyTashkentInternationalTradingCompany${Date.now()}"MChJ` })).json();
  await a.post('/contracts', { supplierId: sup2.id, number: `ДоговорNo.LTUT-003678/2026/SPEC-12/ADDENDUM-3-${Date.now()}`, project: '10260274/3', goods: 'OSB_Влагостойкая_2500x1250x9мм_(1000_листов)_поставка_до_31.12.2026', amount: '99999999', currency: 'USD', openingPaid: '0' });   // самый крупный долг — первым в списке дашборда
  for (const [cur, amount, paid] of [['USD', '6259261.47', '1000'], ['UZS', '105987954962.70', '37988145218.20'], ['RUB', '5532114', '0'], ['EUR', '17800', '0']] as const) {
    const r = await a.post('/contracts', { supplierId: sup.id, number: `Договор №ЛТУТ-003678/2026-${cur} от 03.12.2026 (спецификация №12)`, project: '10260274/3', goods: 'OSB Влагостойкая 2500x1250x9 мм, капотная резинка, дизтопливо', amount, currency: cur, openingPaid: paid });
    expect(r.status(), await r.text()).toBe(201);
  }
  const bad = (await check(page, process.env.E2E_SHOTS ? `${process.env.E2E_SHOTS}/chromium` : undefined)).map((b) => `[Chrome] ${b}`);
  await ctx.close();

  // Движок iPhone (WebKit, как Safari и браузер Telegram на iOS) — если установлен: npx playwright install webkit
  if (existsSync(webkit.executablePath())) {
    const wk = await webkit.launch({ channel: undefined });
    const p = await phone(wk);
    bad.push(...(await check(p.page, process.env.E2E_SHOTS ? `${process.env.E2E_SHOTS}/webkit` : undefined)).map((b) => `[Safari] ${b}`));
    await wk.close();
  }
  expect(bad, bad.join('\n')).toEqual([]);
});
