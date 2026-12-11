import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@prisma/client';
import JSZip from 'jszip';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseContractText } from '../src/memos/contract-extract';
import { DEFAULT_TEMPLATE, fmtAmount, memoNote, normContractNo, parseCustom, shortName, suggest } from '../src/memos/memo-format';

process.env.LOGIN_RATE_LIMIT = '1000';
process.env.TRUST_PROXY_HOPS = '0';

describe('служебная записка: расчёт суммы', () => {
  it('нет оплат, график 30/70 — предлагается 30 % (аванс), есть вариант «вся сумма»', () => {
    const s = suggest({ amount: '100000000', paid: '0', paymentEvents: 0, memos: 0, terms: [{ percent: 30, label: 'предоплата' }, { percent: 70 }] });
    expect(s.options.find((o) => o.recommended)).toMatchObject({ key: 'term', percent: '30', amount: '30000000.00', stage: 'ADVANCE' });
    expect(s.options.find((o) => o.key === 'rest')).toMatchObject({ amount: '100000000.00', stage: 'FULL', recommended: false });
  });
  it('одна оплата по графику 30/70 — второй этап последний: остаток, финальная', () => {
    const s = suggest({ amount: '249210000', paid: '57370100', paymentEvents: 1, memos: 0, terms: [{ percent: 30 }, { percent: 70 }] });
    expect(s.options).toHaveLength(1);
    expect(s.options[0]).toMatchObject({ key: 'rest', percent: '76.98', amount: '191839900.00', stage: 'FINAL', recommended: true });
  });
  it('уже платили 2 раза — весь остаток, даже если в графике есть ещё этапы', () => {
    const s = suggest({ amount: '1000', paid: '600', paymentEvents: 2, memos: 0, terms: [{ percent: 30 }, { percent: 30 }, { percent: 40 }] });
    expect(s.options).toEqual([expect.objectContaining({ key: 'rest', amount: '400.00', percent: '40.00', recommended: true })]);
  });
  it('график 30/30/40 после одной оплаты — промежуточная 30 %', () => {
    const s = suggest({ amount: '1000', paid: '300', paymentEvents: 1, memos: 0, terms: [{ percent: 30 }, { percent: 30 }, { percent: 40 }] });
    expect(s.options.find((o) => o.recommended)).toMatchObject({ key: 'term', amount: '300.00', stage: 'INTERIM' });
  });
  it('оплачен полностью — вариантов нет', () => {
    expect(suggest({ amount: '1000', paid: '1000', paymentEvents: 1, memos: 0 }).options).toEqual([]);
  });
  it('свой ввод: процент, сумма, больше остатка, мусор', () => {
    const s = { amount: '1000.00', remaining: '700.00', paidCount: 1 };
    expect(parseCustom('20%', s)).toEqual({ amount: '200.00', percent: '20.00', stage: 'INTERIM' });
    expect(parseCustom('12,5 %', s)).toMatchObject({ amount: '125.00', percent: '12.50' });
    expect(parseCustom('700', s)).toMatchObject({ amount: '700.00', percent: '70.00', stage: 'FINAL' });
    expect(parseCustom('1 000', s)).toHaveProperty('error');
    expect(parseCustom('сто', s)).toHaveProperty('error');
    expect(parseCustom('0%', s)).toHaveProperty('error');
  });
  it('формат: сумма с пробелами, примечание, короткое имя, номер договора', () => {
    expect(fmtAmount('191839900.00')).toBe('191 839 900');
    expect(fmtAmount('1500.5')).toBe('1 500,50');
    expect(memoNote('76.98', 'FINAL')).toBe('76.98 % оплата (Финальная)');
    expect(memoNote('30.00', 'ADVANCE')).toBe('30 % оплата (Аванс)');
    expect(shortName('Адилов Юсуф')).toBe('Адилов Ю');
    expect(normContractNo('ДОГ № 1241Ш.')).toBe(normContractNo('1241ш'));
    expect(normContractNo('A-15')).toBe(normContractNo('А-15')); // латиница и кириллица
  });
  it('разбор текста договора без ИИ', () => {
    const t = `ДОГОВОР ПОСТАВКИ № 1241Ш\nг. Ташкент «19» ноября 2026 г.\nООО "FERRUM METALL GROUP" ИНН 311692313, Поставщик, и СП ООО «NURA-HIGH-TECHNOLOGIES» ИНН 200000001, Покупатель\n` +
      `2. Общая сумма договора составляет 249 210 000,00 (двести сорок девять миллионов) сум с НДС.\n3. Порядок оплаты: 30% предоплата в течение 5 дней; оставшиеся 70% оплаты после поставки товара.`;
    const d = parseContractText(t, '200000001');
    expect(d).toMatchObject({ contractNumber: '1241Ш', contractDate: '2026-11-19', supplierInn: '311692313', amount: '249210000.00', currency: 'UZS' });
    expect(d.paymentTerms).toEqual([{ percent: 30, label: 'предоплата' }, { percent: 70, label: 'после поставки' }]);
  });
  it('ИНН группами цифр («308 824 313») читается; ИНН нашей компании не принимается за поставщика', () => {
    const t = 'Покупатель: СП ООО «NURA-HIGH-TECHNOLOGIES» ИНН: 308 824 313\nПоставщик: ООО "ALFA STEEL" ИНН 305 111 222';
    expect(parseContractText(t, '308824313')).toMatchObject({ supplierInn: '305111222', supplierInns: ['305111222'] });
    expect(DEFAULT_TEMPLATE.ownInn).toBe('308824313');
  });
});

// ───────── API и бот ─────────

let app: NestExpressApplication, prisma: PrismaClient;
const PW = 'StrongPassw0rd!x';
type S = { agent: ReturnType<typeof request.agent>; csrf: string };
async function login(email: string, password: string): Promise<S & { status: number; body: any }> {
  const agent = request.agent(app.getHttpServer());
  const r = await agent.post('/api/auth/login').send({ email, password });
  return { agent, csrf: r.body?.user?.csrfToken, status: r.status, body: r.body };
}
const post = (s: S, u: string) => s.agent.post(u).set('x-csrf-token', s.csrf);
const put = (s: S, u: string) => s.agent.put(u).set('x-csrf-token', s.csrf);
const get = (s: S, u: string) => s.agent.get(u);
async function user(admin: S, email: string, who: { role?: string }, name?: string) {
  const c = await post(admin, '/api/users').send({ email, name: name ?? email.split('@')[0], ...who, password: PW });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const a = await login(email, PW); await post(a, '/api/auth/change-password').send({ current: PW, next: PW + '2' });
  return { ...(await login(email, PW + '2')), id: c.body.id as string };
}
const uniq = () => randomUUID().slice(0, 8);
let admin: S, mgr: S & { id: string }, viewer: S & { id: string };

// Имитация Telegram Bot API: записывает вызовы, отдаёт файл договора
let tg: Server; const calls: { method: string; body: any }[] = []; let docx: Buffer; const saved: Record<string, string | undefined> = {};
const updates: any[] = [];

beforeAll(async () => {
  const zip = new JSZip();
  zip.file('word/document.xml', `<w:document><w:body><w:p><w:r><w:t>ДОГОВОР ПОСТАВКИ № TB-${'77'}</w:t></w:r></w:p><w:p><w:r><w:t>от 01.12.2026 ООО "BOT SUPPLIER" ИНН 399000111</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>Общая сумма договора составляет 100 000 000 сум.</w:t></w:r></w:p><w:p><w:r><w:t>Порядок оплаты: 30% предоплата, оставшиеся 70% оплаты после поставки.</w:t></w:r></w:p></w:body></w:document>`);
  docx = await zip.generateAsync({ type: 'nodebuffer' });
  tg = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      if (url.startsWith('/file/')) { res.end(docx); return; }
      const method = url.split('/').pop()!;
      const raw = Buffer.concat(chunks);
      let body: any = {};
      if ((req.headers['content-type'] ?? '').includes('json')) body = JSON.parse(raw.toString() || '{}');
      else body = { multipart: true, size: raw.length, hasPdf: raw.includes(Buffer.from('%PDF')) };
      calls.push({ method, body });
      res.setHeader('content-type', 'application/json');
      const result = method === 'getFile' ? { file_path: 'documents/file_1.docx' } : method === 'getMe' ? { username: 'test_doc_bot' } : method === 'getUpdates' ? updates.splice(0) : true;
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise<void>((r) => tg.listen(0, '127.0.0.1', r));
  const port = (tg.address() as any).port;
  for (const [k, v] of Object.entries({ DOC_BOT_TOKEN: 'DOCTOKEN', DOC_BOT_API_BASE: `http://127.0.0.1:${port}`, APP_BASE_URL: 'https://pf.example.test', ANTHROPIC_API_KEY: '' })) { saved[k] = process.env[k]; if (v) process.env[k] = v; else delete process.env[k]; }
  const { createApp } = await import('../src/app.factory');
  app = await createApp({ logger: false }); await app.init(); prisma = new PrismaClient();
  const r = await login('root@example.test', 'InitialPassw0rd!');
  if (r.status === 200) await post(r, '/api/auth/change-password').send({ current: 'InitialPassw0rd!', next: PW });
  admin = await login('root@example.test', PW);
  expect(admin.status).toBe(200);
  mgr = await user(admin, `memo-mgr-${uniq()}@example.test`, { role: 'MANAGER' }, 'Адилов Юсуф');
  viewer = await user(admin, `memo-view-${uniq()}@example.test`, { role: 'VIEWER' });
});
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise((r) => tg.close(r)); await prisma.$disconnect(); await app.close();
});

async function contract(number: string, amount: string, openingPaid: string, taxId?: string) {
  const sup = await post(admin, '/api/suppliers').send({ name: `ООО "MEMO ${uniq()}"`, ...(taxId ? { taxId } : {}) });
  expect(sup.status, JSON.stringify(sup.body)).toBe(201);
  const c = await post(admin, '/api/contracts').send({ supplierId: sup.body.id, number, contractDate: '2026-11-19', project: '10260274', amount, currency: 'UZS', openingPaid });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  return c.body.id as string;
}

describe('служебные записки: API', () => {
  it('расчёт, создание с заявкой, защита от превышения остатка, отмена, PDF и публичная ссылка', async () => {
    const id = await contract(`1241Ш-${uniq()}`, '249210000', '57370100');
    expect((await get(viewer, `/api/memos/suggest?contractId=${id}`)).status).toBe(403);
    const s = (await get(mgr, `/api/memos/suggest?contractId=${id}`)).body;
    expect(s).toMatchObject({ remaining: '191839900.00', paidCount: 1, pending: '0.00' });
    expect(s.options[0]).toMatchObject({ key: 'rest', percent: '76.98', recommended: true });

    expect((await post(viewer, '/api/memos').send({ contractId: id, option: 'rest' })).status).toBe(403);
    expect((await post(mgr, '/api/memos').send({ contractId: id, custom: '300000000' })).status).toBe(400); // больше остатка
    expect((await post(mgr, '/api/memos').send({ contractId: id })).status).toBe(400);
    const m = await post(mgr, '/api/memos').send({ contractId: id, option: 'rest' });
    expect(m.status, JSON.stringify(m.body)).toBe(201);
    expect(m.body.number).toMatch(/^CO-\d+$/);
    expect(Number(m.body.number.slice(3))).toBeGreaterThanOrEqual(3080);

    const memo = await prisma.paymentMemo.findUniqueOrThrow({ where: { id: m.body.id } });
    expect(memo).toMatchObject({ note: '76.98 % оплата (Финальная)', responsible: 'Адилов Ю', orderNo: '10260274', stage: 'FINAL', source: 'WEB' });
    const req = await prisma.paymentRequest.findUniqueOrThrow({ where: { id: memo.requestId! } });
    expect(req.amount.toFixed(2)).toBe('191839900.00');
    expect(req.status).toBe('REQUESTED');

    // Остаток уже запрошен — вторая записка невозможна
    const s2 = (await get(mgr, `/api/memos/suggest?contractId=${id}`)).body;
    expect(s2).toMatchObject({ remaining: '0.00', pending: '191839900.00', options: [] });
    expect((await post(mgr, '/api/memos').send({ contractId: id, option: 'rest' })).status).toBe(400);

    // Печать: из приложения и по публичной ссылке без входа
    const pdf = await get(mgr, `/api/memos/${m.body.id}/pdf`).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (c: Buffer) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    expect(m.body.viewUrl).toBe(`https://pf.example.test/api/memos/p/${memo.viewToken}`);
    const pub = await request(app.getHttpServer()).get(`/api/memos/p/${memo.viewToken}`);
    expect(pub.status).toBe(200);
    expect(pub.headers['x-robots-tag']).toMatch(/noindex/);
    expect((await request(app.getHttpServer()).get(`/api/memos/p/${'x'.repeat(32)}`)).status).toBe(404);
    expect((await request(app.getHttpServer()).get(`/api/memos/${m.body.id}/pdf`)).status).toBe(401);

    // Отмена: заявка тоже отменяется, остаток снова доступен
    expect((await post(mgr, `/api/memos/${m.body.id}/cancel`)).status).toBe(204);
    expect((await prisma.paymentRequest.findUniqueOrThrow({ where: { id: memo.requestId! } })).status).toBe('CANCELLED');
    expect((await get(mgr, `/api/memos/suggest?contractId=${id}`)).body.remaining).toBe('191839900.00');
    expect((await post(mgr, `/api/memos/${m.body.id}/cancel`)).status).toBe(400);
    const list = (await get(viewer, `/api/memos?contractId=${id}`)).body.items;
    expect(list).toEqual([expect.objectContaining({ number: m.body.number, status: 'CANCELLED', requestStatus: 'CANCELLED' })]);
    expect(await prisma.auditLog.count({ where: { entityId: m.body.id, action: { in: ['memo.create', 'memo.cancel'] } } })).toBe(2);
  });

  it('свой процент; номера идут подряд; шаблон меняет только администратор', async () => {
    const id = await contract(`P-${uniq()}`, '1000000', '0');
    const a = (await post(mgr, '/api/memos').send({ contractId: id, custom: '25%' })).body;
    const b = (await post(mgr, '/api/memos').send({ contractId: id, custom: '100000' })).body;
    expect(Number(b.number.slice(3))).toBe(Number(a.number.slice(3)) + 1);
    const ma = await prisma.paymentMemo.findUniqueOrThrow({ where: { id: a.id } });
    expect(ma).toMatchObject({ note: '25 % оплата (Аванс)' });
    expect(ma.amount.toFixed(2)).toBe('250000.00');

    const t = (await get(mgr, '/api/memos/template')).body;
    expect(t).toMatchObject({ prefix: 'CO-', copiesPerPage: 3 });
    expect((await put(mgr, '/api/memos/template').send(t)).status).toBe(403);
    expect((await put(admin, '/api/memos/template').send({ ...t, copiesPerPage: 5 })).status).toBe(400);
    expect((await put(admin, '/api/memos/template').send({ ...t, signers: [...t.signers, { title: 'Главный бухгалтер', name: 'Иванова А.' }] })).status).toBe(200);
    expect((await get(mgr, '/api/memos/template')).body.signers).toHaveLength(4);
    expect((await put(admin, '/api/memos/template').send(t)).status).toBe(200);
  });
});

describe('бот документов', () => {
  const chat = 555000 + Math.floor(Math.random() * 1000);
  const msg = (extra: object) => ({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, chat: { id: chat, type: 'private' }, from: { id: chat, username: 'tester' }, ...extra } });
  const texts = () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text as string);

  it('привязка по коду, договор из файла (Word) -> график 30/70 -> записка на 30 %: PDF и ссылка', async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    const bot = app.get(DocBotService);
    const number = `TB-77`;
    await prisma.contract.updateMany({ where: { number }, data: { number: `old-${uniq()}` } }); // повторный запуск на той же БД
    const id = await contract(number, '100000000', '0', '399000111');

    // Без привязки бот ничего не делает, только объясняет
    calls.length = 0;
    await bot.handle(msg({ text: 'TB-77' }));
    expect(texts().at(-1)).toMatch(/не привязан/);

    const link = await post(mgr, '/api/memos/telegram/link');
    expect(link.status).toBe(201);
    expect(link.body.deepLink).toBe(`https://t.me/test_doc_bot?start=${link.body.code}`);
    await bot.handle(msg({ text: '/start WRONGCODE' }));
    expect(texts().at(-1)).toMatch(/недействителен/);
    await bot.handle(msg({ text: `/start ${link.body.code}` }));
    expect(texts().at(-1)).toMatch(/вы вошли как Адилов Юсуф/);
    expect((await get(mgr, '/api/memos/telegram')).body).toMatchObject({ botConfigured: true, aiConfigured: false, links: [{ id: String(chat), username: 'tester' }] });

    // Группы игнорируются
    calls.length = 0;
    await bot.handle({ update_id: 1, message: { message_id: 2, chat: { id: -100, type: 'group' }, from: { id: chat }, text: 'TB-77' } } as any);
    expect(calls).toHaveLength(0);

    // Файл договора
    await bot.handle(msg({ document: { file_id: 'F1', file_name: 'Договор TB-77.docx', file_size: docx.length } }));
    const card = calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(card.body.text).toMatch(/Остаток к оплате: 100 000 000 UZS/);
    expect(card.body.text).toMatch(/График: 30 % предоплата → 70 % после поставки/);
    const kb = card.body.reply_markup.inline_keyboard.flat();
    expect(kb[0]).toMatchObject({ text: '✅ 30 % — 30 000 000 UZS', callback_data: 'opt:term' });
    expect((await prisma.contract.findUniqueOrThrow({ where: { id } })).paymentTerms).toEqual([{ percent: 30, label: 'предоплата' }, { percent: 70, label: 'после поставки' }]);
    expect(await prisma.contractDocument.count({ where: { contractId: id } })).toBe(1);

    // Кнопка «по графику» -> записка
    calls.length = 0;
    await bot.handle({ update_id: 2, callback_query: { id: 'q1', from: { id: chat }, data: 'opt:term', message: { message_id: 3, chat: { id: chat, type: 'private' } } } });
    const memo = await prisma.paymentMemo.findFirstOrThrow({ where: { contractId: id }, orderBy: { seq: 'desc' } });
    expect(memo).toMatchObject({ source: 'BOT', note: '30 % оплата (Аванс)', stage: 'ADVANCE' });
    expect(memo.amount.toFixed(2)).toBe('30000000.00');
    expect(calls.find((c) => c.method === 'sendDocument')?.body).toMatchObject({ multipart: true, hasPdf: true });
    expect(texts().at(-1)).toContain(`https://pf.example.test/api/memos/p/${memo.viewToken}`);
    // Старая кнопка больше не действует
    await bot.handle({ update_id: 3, callback_query: { id: 'q2', from: { id: chat }, data: 'opt:term', message: { message_id: 3, chat: { id: chat, type: 'private' } } } });
    expect(texts().at(-1)).toMatch(/уже не действует/);
    expect(await prisma.paymentMemo.count({ where: { contractId: id } })).toBe(1);

    // Номер текстом -> свой процент; ошибка ввода оставляет в режиме ввода
    await bot.handle(msg({ text: 'tb 77' }));
    expect(texts().at(-1)).toMatch(/Уже в заявках \(не оплачено\): 30 000 000/);
    await bot.handle({ update_id: 4, callback_query: { id: 'q3', from: { id: chat }, data: 'custom', message: { message_id: 4, chat: { id: chat, type: 'private' } } } });
    await bot.handle(msg({ text: '95%' }));
    expect(texts().at(-1)).toMatch(/больше остатка/);
    await bot.handle(msg({ text: '10%' }));
    expect(await prisma.paymentMemo.count({ where: { contractId: id, status: 'ACTIVE' } })).toBe(2);

    // Опрос: смещение сохраняется
    updates.push(msg({ text: '/help' }));
    expect(await bot.pollOnce(0)).toBe(1);
    expect(((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'docBotOffset' } })).value as any).offset).toBeGreaterThan(0);
  });

  it('неизвестный договор: предложение создать из файла (только с правом на договоры)', async () => {
    const { DocBotService } = await import('../src/memos/doc-bot.service');
    const bot = app.get(DocBotService);
    await prisma.contract.updateMany({ where: { number: 'TB-77' }, data: { number: `old-${uniq()}` } });
    calls.length = 0;
    await bot.handle(msg({ document: { file_id: 'F2', file_name: 'c.docx', file_size: docx.length } }));
    const last = calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(last.body.text).toMatch(/не найден в реестре/);
    expect(last.body.reply_markup.inline_keyboard[0][0].callback_data).toBe('newc');
    await bot.handle({ update_id: 5, callback_query: { id: 'q4', from: { id: chat }, data: 'newc', message: { message_id: 5, chat: { id: chat, type: 'private' } } } });
    const c = await prisma.contract.findFirstOrThrow({ where: { number: 'TB-77', status: 'ACTIVE' }, include: { supplier: true } });
    expect(c.supplier).toMatchObject({ taxId: '399000111' });
    expect(c.amount.toFixed(2)).toBe('100000000.00');
    expect(texts().at(-1)).toMatch(/Сколько оплачиваем/);
  });
});
