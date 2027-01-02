import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PushService } from '../src/notifications/push.service';
import { MorningService } from '../src/notifications/morning.service';

process.env.LOGIN_RATE_LIMIT = '1000';
process.env.TRUST_PROXY_HOPS = '0';

let app: NestExpressApplication, prisma: PrismaClient;
const PW = 'StrongPassw0rd!x';
const PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0';
const PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
type S = { agent: ReturnType<typeof request.agent>; csrf: string; ua: string; id: string };
async function login(email: string, password: string, ua = PC): Promise<S & { status: number }> {
  const agent = request.agent(app.getHttpServer());
  const r = await agent.post('/api/auth/login').set('user-agent', ua).send({ email, password });
  return { agent, csrf: r.body?.user?.csrfToken, ua, id: r.body?.user?.id, status: r.status };
}
const post = (s: S, u: string) => s.agent.post(u).set('x-csrf-token', s.csrf).set('user-agent', s.ua);
const get = (s: S, u: string) => s.agent.get(u).set('user-agent', s.ua);
const uniq = () => randomUUID().slice(0, 8);
async function user(role: string, ua = PC) {
  const email = `ph-${role.toLowerCase()}-${uniq()}@e2e.local`;
  const c = await post(admin, '/api/users').send({ email, name: `TESTOV ${role} ${uniq()}`, role, password: PW });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const a = await login(email, PW); await post(a, '/api/auth/change-password').send({ current: PW, next: PW + '2' });
  return login(email, PW + '2', ua);
}
let admin: S, mgr: S, fin: S;
const today = new Date().toISOString().slice(0, 10);
async function contract(amount = '1000') {
  const sup = await post(mgr, '/api/suppliers').send({ name: `TESTOV SUP ${uniq()}` });
  const c = await post(mgr, '/api/contracts').send({ supplierId: sup.body.id, number: `PH-${uniq()}`, amount, currency: 'USD', openingPaid: '0' });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  return c.body.id as string;
}

beforeAll(async () => {
  const { createApp } = await import('../src/app.factory');
  app = await createApp({ logger: false }); await app.init(); prisma = new PrismaClient();
  const r = await login('root@example.test', 'InitialPassw0rd!');
  if (r.status === 200) await post(r, '/api/auth/change-password').send({ current: 'InitialPassw0rd!', next: PW });
  admin = await login('root@example.test', PW);
  expect(admin.status).toBe(200);
  mgr = await user('MANAGER'); fin = await user('FINANCE');
});
afterAll(async () => { await prisma.$disconnect(); await app.close(); });

describe('телефон и компьютер: действия и документы', () => {
  it('платёж на подтверждение: финансисту уведомление; «✅ Подтвердить» из push — по токену и только при его входе', async () => {
    const cid = await contract();
    const p = await post(mgr, '/api/payments').send({ contractId: cid, paymentDate: today, amount: '100', idempotencyKey: randomUUID(), submit: true });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    await expect.poll(async () => (await prisma.userNotification.findFirst({ where: { userId: fin.id, url: `/payments/${p.body.id}` } }))?.title, { timeout: 5000 }).toBe('💳 Платёж на подтверждение');
    expect(await prisma.userNotification.count({ where: { userId: mgr.id, url: `/payments/${p.body.id}` } })).toBe(0);   // автору — нет

    const push = app.get(PushService);
    const token = await push.actToken(fin.id, { kind: 'payment', id: p.body.id });
    // без входа, чужой вход, подделанный токен — ничего не делают
    const anon = await request(app.getHttpServer()).post('/api/push/act').send({ token });
    expect(anon.body).toMatchObject({ ok: false, title: 'Нужно войти' });
    expect((await mgr.agent.post('/api/push/act').send({ token })).body.ok).toBe(false);
    expect((await fin.agent.post('/api/push/act').send({ token: token.slice(0, -2) + 'xx' })).body).toMatchObject({ ok: false, title: 'Уведомление устарело' });
    expect((await prisma.payment.findUnique({ where: { id: p.body.id } }))!.status).toBe('PENDING');
    // настоящий: cookie финансиста, без CSRF-заголовка (его заменяет токен)
    const ok = await fin.agent.post('/api/push/act').send({ token });
    expect(ok.body, JSON.stringify(ok.body)).toMatchObject({ ok: true, title: '✅ Платёж подтверждён' });
    expect((await prisma.payment.findUnique({ where: { id: p.body.id } }))!.status).toBe('APPROVED');
    // повторно — понятный отказ, а не ошибка
    expect((await fin.agent.post('/api/push/act').send({ token })).body).toMatchObject({ ok: false });
    // срок токена
    expect(await push.verifyAct(token)).toMatchObject({ u: fin.id, k: 'payment' });
  });

  it('утренняя сводка и напоминания о сроке оплаты — только суперадминистратору', async () => {
    const cid = await contract('5000');
    const in3 = new Date(Date.now() + 3 * 86400_000);
    const day = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    await prisma.paymentRequest.create({ data: { contractId: cid, amount: '987654321.50', currency: 'USD', dueDate: new Date(day(in3)), status: 'APPROVED', createdById: mgr.id } });
    await prisma.paymentRequest.create({ data: { contractId: cid, amount: '876543210', currency: 'USD', dueDate: new Date(day(new Date())), status: 'REQUESTED', createdById: mgr.id } });
    expect((await post(fin, '/api/push/morning')).status).toBe(403);
    const r = await post(admin, '/api/push/morning');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.sent).toBeGreaterThanOrEqual(3);
    const mine = await prisma.userNotification.findMany({ where: { userId: admin.id }, orderBy: { createdAt: 'desc' }, take: 3 });
    expect(mine.some((n) => n.title.startsWith('☀️ Сводка на'))).toBe(true);
    const now = mine.find((n) => n.title.startsWith('⏰ Сегодня срок оплаты'));
    expect(now?.body).toContain('876 543 210 USD (ещё не согласована)');
    expect(mine.find((n) => n.title.startsWith('📅 Через 3 дня'))?.body).toContain('987 654 321,5');
    expect(await prisma.userNotification.count({ where: { userId: fin.id, title: { startsWith: '☀️' } } })).toBe(0);
    // плановый запуск — один раз в день
    const m = app.get(MorningService);
    await m.run();
    expect((await m.run()).skipped).toBe(true);
  });

  it('скан с телефона: страницы-снимки → один PDF на компьютер', async () => {
    const pc = await user('MANAGER');
    const phone = await login((await prisma.user.findUniqueOrThrow({ where: { id: pc.id } })).email, PW + '2', PHONE);
    const s = await post(pc, '/api/devices/scan');
    expect(s.status).toBe(201);
    const page = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
    const up = await post(phone, '/api/devices/scan/pdf').field('id', s.body.id).field('secret', s.body.secret).field('name', 'Скан TESTOV')
      .attach('pages', await page(600, 800), { filename: 'page-1.jpg', contentType: 'image/jpeg' })
      .attach('pages', await page(900, 600), { filename: 'page-2.jpg', contentType: 'image/jpeg' });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    expect(up.body).toMatchObject({ name: 'Скан TESTOV.pdf', pages: 2 });
    const st = (await get(pc, `/api/devices/scan/${s.body.id}`)).body;
    expect(st.files).toHaveLength(1);
    expect(st.files[0]).toMatchObject({ name: 'Скан TESTOV.pdf', mime: 'application/pdf' });
    const f = await post(pc, `/api/devices/scan/${s.body.id}/files/${st.files[0].id}/take`).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    const pdf = (f.body as Buffer).toString('latin1');
    expect(pdf.startsWith('%PDF')).toBe(true);
    expect(pdf.match(/\/Type \/Page\b/g)?.length).toBe(2);
    // не снимки — отказ
    const bad = await post(phone, '/api/devices/scan/pdf').field('id', s.body.id).field('secret', s.body.secret).attach('pages', Buffer.from('%PDF-1.4'), { filename: 'x.pdf', contentType: 'application/pdf' });
    expect(bad.status).toBe(400);
  });

  it('файл с компьютера на телефон: ссылка только для себя, файл открывается несколько раз', async () => {
    const pc = await user('MANAGER');
    const phone = await login((await prisma.user.findUniqueOrThrow({ where: { id: pc.id } })).email, PW + '2', PHONE);
    const r = await post(pc, '/api/devices/send-file').field('name', 'Акт сверки TESTOV.pdf').attach('file', Buffer.from('%PDF-1.4 TESTOV ACT'), { filename: 'act.pdf', contentType: 'application/pdf' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.path).toMatch(/^\/link#[0-9a-f-]{36}\.[A-Za-z0-9_-]+$/);
    const ref = { id: r.body.id, secret: r.body.secret };
    const info = await post(phone, '/api/devices/links/info').send(ref);
    expect(info.body).toMatchObject({ kind: 'send', file: { name: 'Акт сверки TESTOV.pdf', mime: 'application/pdf' } });
    for (let i = 0; i < 2; i++) {
      const g = await post(phone, '/api/devices/send-file/get').send(ref).buffer(true);
      expect(g.status).toBe(200);
      expect(decodeURIComponent(g.headers['x-name'])).toBe('Акт сверки TESTOV.pdf');
    }
    expect((await post(mgr, '/api/devices/send-file/get').send(ref)).status).toBe(403);
    expect((await post(mgr, '/api/devices/links/info').send(ref)).status).toBe(403);
    expect((await post(phone, '/api/devices/send-file/get').send({ ...ref, secret: 'x'.repeat(32) })).status).toBe(404);
    // HTML не откроется как страница сайта — только скачивание
    const h = await post(pc, '/api/devices/send-file').attach('file', Buffer.from('<script>alert(1)</script>'), { filename: 'x.html', contentType: 'text/html' });
    const hg = await post(phone, '/api/devices/send-file/get').send({ id: h.body.id, secret: h.body.secret }).buffer(true);
    expect(hg.headers['content-type']).toContain('application/octet-stream');
    expect(hg.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('вход по отпечатку: вызовы выдаются, чужие и просроченные не принимаются; список ключей', async () => {
    const o = await post(mgr, '/api/passkeys/register/options').set('origin', 'http://localhost:3100');
    expect(o.status, JSON.stringify(o.body)).toBe(200);
    expect(o.body.options).toMatchObject({ rp: { id: 'localhost', name: 'Procurement Finance' }, authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
    const l = await request(app.getHttpServer()).post('/api/passkeys/login/options').set('origin', 'http://localhost:3100');
    expect(l.status).toBe(200);
    expect(l.body.options.rpId).toBe('localhost');
    // вызов входа не подходит для регистрации и одноразовый
    const wrong = await post(mgr, '/api/passkeys/register').set('origin', 'http://localhost:3100').send({ challengeId: l.body.challengeId, response: { id: 'x' } });
    expect(wrong.status).toBe(400);
    const again = await request(app.getHttpServer()).post('/api/passkeys/login').set('origin', 'http://localhost:3100').send({ challengeId: l.body.challengeId, response: { id: 'x' } });
    expect(again.status).toBe(400);
    expect((await get(mgr, '/api/passkeys')).body.items).toEqual([]);
  });

  it('QR-код на служебной записке: страница проверки — подлинная, изменённая, не найдена', async () => {
    const cid = (await post(mgr, '/api/contracts').send({ supplierId: (await post(mgr, '/api/suppliers').send({ name: `ООО "TESTOV QR ${uniq()}"` })).body.id, number: `QR-${uniq()}`, contractDate: '2026-11-19', amount: '1000000', currency: 'UZS', openingPaid: '0' })).body.id;
    const pr = await mgr.agent.put('/api/memos/profile').set('x-csrf-token', mgr.csrf).send({ name: 'TESTOV Ivan', phone: '90 000 00 00', start: `QR${Math.floor(Math.random() * 9000 + 1000)}` });
    expect(pr.status, JSON.stringify(pr.body)).toBe(200);
    const m = await post(mgr, '/api/memos').send({ contractId: cid, custom: '10%' });
    expect(m.status, JSON.stringify(m.body)).toBe(201);
    const memoId = m.body.id ?? m.body.memo?.id;
    const path = (await get(mgr, `/api/memos/${memoId}/check`)).body.path as string;
    if (process.env.PF_SAVE_PDF) require('node:fs').writeFileSync(process.env.PF_SAVE_PDF, (await get(mgr, `/api/memos/${memoId}/pdf`).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); })).body);
    expect(path).toMatch(/^\/m\/.+\.[A-Za-z0-9_-]{10}$/);
    const code = path.slice(3);
    const v = (await get(mgr, `/api/memos/verify/${code}`)).body;
    expect(v, JSON.stringify(v)).toMatchObject({ found: true, authentic: true, status: 'ACTIVE' });
    expect(v.totals[0]).toMatchObject({ currency: 'UZS' });
    const forged = (await get(mgr, `/api/memos/verify/${code.slice(0, -3)}abc`)).body;
    expect(forged).toMatchObject({ found: true, authentic: false });
    expect((await get(mgr, `/api/memos/verify/NO-SUCH-${uniq()}.abcdefghij`)).body).toEqual({ found: false });
    // другой менеджер чужую записку не видит
    const other = await user('MANAGER');
    expect((await get(other, `/api/memos/verify/${code}`)).body).toEqual({ found: false });
  });
});
