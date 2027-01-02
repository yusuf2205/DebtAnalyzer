import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@prisma/client';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { deviceName } from '../src/devices/devices.controller';

process.env.LOGIN_RATE_LIMIT = '1000';
process.env.TRUST_PROXY_HOPS = '0';

let app: NestExpressApplication, prisma: PrismaClient;
const PW = 'StrongPassw0rd!x';
const PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0';
const PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
type S = { agent: ReturnType<typeof request.agent>; csrf: string; ua: string };
async function login(email: string, password: string, ua = PC): Promise<S & { status: number; body: any }> {
  const agent = request.agent(app.getHttpServer());
  const r = await agent.post('/api/auth/login').set('user-agent', ua).send({ email, password });
  return { agent, csrf: r.body?.user?.csrfToken, ua, status: r.status, body: r.body };
}
const post = (s: S, u: string) => s.agent.post(u).set('x-csrf-token', s.csrf).set('user-agent', s.ua);
const put = (s: S, u: string) => s.agent.put(u).set('x-csrf-token', s.csrf).set('user-agent', s.ua);
const del = (s: S, u: string) => s.agent.delete(u).set('x-csrf-token', s.csrf).set('user-agent', s.ua);
const get = (s: S, u: string) => s.agent.get(u).set('user-agent', s.ua);
const uniq = () => randomUUID().slice(0, 8);
async function user(admin: S, email: string) {
  const c = await post(admin, '/api/users').send({ email, name: 'TESTOV ' + email.split('@')[0], role: 'MANAGER', password: PW });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const a = await login(email, PW); await post(a, '/api/auth/change-password').send({ current: PW, next: PW + '2' });
  return c.body.id as string;
}
let admin: S;
const b64u = (b: Buffer) => b.toString('base64url');
const subOf = (endpoint: string) => { const e = createECDH('prime256v1'); e.generateKeys(); return { endpoint, keys: { p256dh: b64u(e.getPublicKey()), auth: b64u(randomBytes(16)) } }; };

beforeAll(async () => {
  const { createApp } = await import('../src/app.factory');
  app = await createApp({ logger: false }); await app.init(); prisma = new PrismaClient();
  const r = await login('root@example.test', 'InitialPassw0rd!');
  if (r.status === 200) await post(r, '/api/auth/change-password').send({ current: 'InitialPassw0rd!', next: PW });
  admin = await login('root@example.test', PW);
  expect(admin.status).toBe(200);
});
afterAll(async () => { await prisma.$disconnect(); await app.close(); });

describe('связка устройств', () => {
  it('название устройства по строке браузера', () => {
    expect(deviceName(PC)).toBe('Windows · Edge');
    expect(deviceName(PHONE)).toBe('Android · Chrome');
    expect(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1')).toBe('iPhone · Safari');
    expect(deviceName('Mozilla/5.0 (Windows NT 10.0) ProcurementFinance/1.1.0 Chrome/130 Electron/33.0')).toBe('Windows · приложение для ПК');
    expect(deviceName(null)).toBe('Неизвестное устройство');
  });

  it('мои устройства: список, выйти на одном (и его push уходит), выйти на всех остальных', async () => {
    const email = `dev-${uniq()}@e2e.local`; await user(admin, email);
    const pc = await login(email, PW + '2', PC);
    const phone = await login(email, PW + '2', PHONE);
    const l = (await get(pc, '/api/devices')).body.items;
    expect(l[0]).toMatchObject({ current: true, name: 'Windows · Edge', mobile: false });
    const ph = l.find((x: any) => x.name === 'Android · Chrome');
    expect(ph).toMatchObject({ current: false, mobile: true, push: false });

    // телефон подписан на уведомления — подписка привязана к его входу
    expect((await post(phone, '/api/push/subscribe').send({ subscription: subOf(`https://push.example.test/${uniq()}`) })).status).toBe(204);
    expect((await get(pc, '/api/devices')).body.items.find((x: any) => x.id === ph.id).push).toBe(true);

    expect((await del(pc, `/api/devices/${l[0].id}`)).status).toBe(400);                 // себя — кнопкой «Выйти»
    expect((await del(phone, `/api/devices/${randomUUID()}`)).status).toBe(404);
    const other = await login('root@example.test', PW);
    expect((await del(other, `/api/devices/${ph.id}`)).status).toBe(404);             // чужое устройство не найти
    expect((await del(pc, `/api/devices/${ph.id}`)).status).toBe(204);
    expect((await get(phone, '/api/auth/me')).status).toBe(401);                       // телефон вышел
    expect(await prisma.pushSubscription.count({ where: { sessionId: ph.id } })).toBe(0); // и уведомления туда больше не идут
    expect((await get(pc, '/api/devices')).body.items.some((x: any) => x.id === ph.id)).toBe(false);

    const a = await login(email, PW + '2', PHONE), b = await login(email, PW + '2', PHONE);
    expect((await post(pc, '/api/devices/logout-others')).body.revoked).toBe(3);   // два телефона и вход, где меняли пароль
    expect((await get(a, '/api/auth/me')).status).toBe(401);
    expect((await get(b, '/api/auth/me')).status).toBe(401);
    expect((await get(pc, '/api/auth/me')).status).toBe(200);
    const aud = await prisma.auditLog.findMany({ where: { action: { in: ['auth.device_logout', 'auth.logout_others'] }, userEmail: email } });
    expect(aud.map((x) => x.action).sort()).toEqual(['auth.device_logout', 'auth.logout_others']);
  });

  it('вход на компьютере по QR-коду: телефон разрешает — компьютер входит один раз; отклонить; чужой секрет; устаревший', async () => {
    const email = `qr-${uniq()}@e2e.local`; await user(admin, email);
    const phone = await login(email, PW + '2', PHONE);
    const pcAgent = request.agent(app.getHttpServer());
    const start = await pcAgent.post('/api/devices/qr-login').set('user-agent', PC).send({});
    expect(start.status).toBe(201);
    const { id, secret } = start.body;
    expect(secret.length).toBeGreaterThanOrEqual(30);
    expect((await pcAgent.post('/api/devices/qr-login/poll').send({ id, secret })).body).toEqual({ status: 'pending' });
    expect((await pcAgent.post('/api/devices/qr-login/poll').send({ id, secret: 'x'.repeat(32) })).status).toBe(404);
    expect((await pcAgent.get('/api/auth/me')).status).toBe(401);

    // телефон: что за вход — видно устройство компьютера
    expect((await post(phone, '/api/devices/links/info').send({ id, secret: 'y'.repeat(32) })).status).toBe(404);
    const info = (await post(phone, '/api/devices/links/info').send({ id, secret })).body;
    expect(info).toMatchObject({ kind: 'login', status: 'pending', device: 'Windows · Edge' });
    expect((await post(phone, '/api/devices/links/approve').send({ id, secret })).status).toBe(200);
    expect((await post(phone, '/api/devices/links/approve').send({ id, secret })).status).toBe(410);   // один раз

    const ok = await pcAgent.post('/api/devices/qr-login/poll').set('user-agent', PC).send({ id, secret });
    expect(ok.body.status).toBe('approved');
    expect(ok.body.user.email).toBe(email);
    expect(ok.headers['set-cookie']?.join(';')).toMatch(/pf_session=/);
    const me = await pcAgent.get('/api/auth/me');
    expect(me.status).toBe(200); expect(me.body.user.email).toBe(email);
    expect((await pcAgent.post('/api/devices/qr-login/poll').send({ id, secret })).body).toEqual({ status: 'expired' });   // второй раз не войти
    const aud = await prisma.auditLog.findFirst({ where: { action: 'auth.login', userEmail: email, meta: { path: ['via'], equals: 'qr' } } });
    expect(aud).not.toBeNull();

    // отклонили на телефоне
    const s2 = (await request(app.getHttpServer()).post('/api/devices/qr-login').send({})).body;
    expect((await post(phone, '/api/devices/links/deny').send({ id: s2.id, secret: s2.secret })).status).toBe(200);
    expect((await request(app.getHttpServer()).post('/api/devices/qr-login/poll').send({ id: s2.id, secret: s2.secret })).body).toEqual({ status: 'denied' });

    // устарел
    const s3 = (await request(app.getHttpServer()).post('/api/devices/qr-login').send({})).body;
    await prisma.deviceLink.update({ where: { id: s3.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await post(phone, '/api/devices/links/approve').send({ id: s3.id, secret: s3.secret })).status).toBe(410);
    expect((await request(app.getHttpServer()).post('/api/devices/qr-login/poll').send({ id: s3.id, secret: s3.secret })).body).toEqual({ status: 'expired' });
    // без входа разрешить нельзя
    expect((await request(app.getHttpServer()).post('/api/devices/links/approve').send({ id, secret })).status).toBe(401);
  });

  it('телефон как сканер: компьютер начинает (push на телефон), телефон отправляет снимок, компьютер забирает один раз; чужой сотрудник — нет', async () => {
    const sent: { endpoint: string; payload: any }[] = [];
    const spy = vi.spyOn(webpush, 'sendNotification').mockImplementation((async (s: { endpoint: string }, payload: string) => { sent.push({ endpoint: s.endpoint, payload: JSON.parse(payload) }); return { statusCode: 201, body: '', headers: {} }; }) as never);
    try {
      const email = `scan-${uniq()}@e2e.local`; await user(admin, email);
      const pc = await login(email, PW + '2', PC);
      const phone = await login(email, PW + '2', PHONE);
      const pcSub = subOf(`https://push.example.test/pc-${uniq()}`), phSub = subOf(`https://push.example.test/ph-${uniq()}`);
      await post(pc, '/api/push/subscribe').send({ subscription: pcSub });
      await post(phone, '/api/push/subscribe').send({ subscription: phSub });

      const s = (await post(pc, '/api/devices/scan').send({})).body;
      expect(s.sent).toBe(1);                                          // только на телефон, не на сам компьютер
      expect(sent[0]!.endpoint).toBe(phSub.endpoint);
      expect(sent[0]!.payload).toMatchObject({ title: '📷 Сфотографируйте документ', url: `/link#${s.id}.${s.secret}` });

      expect((await post(phone, '/api/devices/links/info').send({ id: s.id, secret: s.secret })).body).toMatchObject({ kind: 'scan', files: 0 });
      const up = await phone.agent.post('/api/devices/scan/files').set('x-csrf-token', phone.csrf)
        .field('id', s.id).field('secret', s.secret).attach('file', Buffer.from('%PDF-1.4 TESTOV'), { filename: 'Снимок TESTOV.pdf', contentType: 'application/pdf' });
      expect(up.status, JSON.stringify(up.body)).toBe(201);
      const bad = await phone.agent.post('/api/devices/scan/files').set('x-csrf-token', phone.csrf)
        .field('id', s.id).field('secret', s.secret).attach('file', Buffer.from('MZ'), { filename: 'x.exe', contentType: 'application/x-msdownload' });
      expect(bad.status).toBe(400);

      // другой сотрудник с этим QR-кодом ничего не отправит и не увидит
      const otherEmail = `scan2-${uniq()}@e2e.local`; await user(admin, otherEmail);
      const other = await login(otherEmail, PW + '2', PHONE);
      expect((await post(other, '/api/devices/links/info').send({ id: s.id, secret: s.secret })).status).toBe(403);
      expect((await get(other, `/api/devices/scan/${s.id}`)).status).toBe(404);

      const st = (await get(pc, `/api/devices/scan/${s.id}`)).body;
      expect(st.expired).toBe(false);
      expect(st.files).toHaveLength(1);
      expect(st.files[0]).toMatchObject({ name: 'Снимок TESTOV.pdf', mime: 'application/pdf' });
      expect((await post(other, `/api/devices/scan/${s.id}/files/${st.files[0].id}/take`)).status).toBe(404);
      const f = await post(pc, `/api/devices/scan/${s.id}/files/${st.files[0].id}/take`).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
      expect(f.status).toBe(200);
      expect(decodeURIComponent(f.headers['x-name'])).toBe('Снимок TESTOV.pdf');
      expect((f.body as Buffer).toString()).toBe('%PDF-1.4 TESTOV');
      expect((await get(pc, `/api/devices/scan/${s.id}`)).body.files).toHaveLength(0);       // забран — на сервере не остался
    } finally { spy.mockRestore(); }
  });

  it('открыть на другом устройстве; продолжить с того места; общие черновики', async () => {
    const sent: { endpoint: string; payload: any }[] = [];
    const spy = vi.spyOn(webpush, 'sendNotification').mockImplementation((async (s: { endpoint: string }, payload: string) => { sent.push({ endpoint: s.endpoint, payload: JSON.parse(payload) }); return { statusCode: 201, body: '', headers: {} }; }) as never);
    try {
      const email = `cont-${uniq()}@e2e.local`; await user(admin, email);
      const pc = await login(email, PW + '2', PC);
      const phone = await login(email, PW + '2', PHONE);
      const phSub = subOf(`https://push.example.test/ph-${uniq()}`);
      await post(phone, '/api/push/subscribe').send({ subscription: phSub });

      expect((await post(pc, '/api/devices/send').send({ path: '/contracts/abc?tab=docs', title: 'Договор №TEST-1' })).body.sent).toBe(1);
      expect(sent.at(-1)!.payload).toMatchObject({ title: '📲 Договор №TEST-1', url: '/contracts/abc?tab=docs' });
      expect(sent.at(-1)!.payload.body).toContain('с компьютера');
      for (const path of ['https://evil.example/x', '//evil.example', '/api/users', 'javascript:alert(1)']) expect((await post(pc, '/api/devices/send').send({ path })).status, path).toBe(400);

      // продолжить: открыли договор на компьютере — телефон предлагает его
      expect((await get(phone, '/api/devices/continue')).body.place).toBeNull();
      expect((await put(pc, '/api/devices/place').send({ path: '/contracts/abc', title: 'Договор №TEST-1' })).status).toBe(204);
      const c = (await get(phone, '/api/devices/continue')).body.place;
      expect(c).toMatchObject({ path: '/contracts/abc', title: 'Договор №TEST-1', device: 'Windows · Edge', mobile: false });
      expect((await get(pc, '/api/devices/continue')).body.place).toBeNull();        // на самом компьютере — не предлагать
      // на телефоне потом открыли другое — старое с компьютера больше не предлагается
      await new Promise((r) => setTimeout(r, 20));
      await put(phone, '/api/devices/place').send({ path: '/suppliers/x', title: 'TESTOV MCHJ' });
      expect((await get(phone, '/api/devices/continue')).body.place).toBeNull();
      expect((await get(pc, '/api/devices/continue')).body.place).toMatchObject({ path: '/suppliers/x', device: 'Android · Chrome', mobile: true });

      // черновики
      expect((await get(pc, '/api/devices/drafts/memo-new')).body.draft).toBeNull();
      expect((await put(phone, '/api/devices/drafts/memo-new').send({ data: { note: 'TESTOV', sum: '100' } })).status).toBe(204);
      const d = (await get(pc, '/api/devices/drafts/memo-new')).body.draft;
      expect(d).toMatchObject({ data: { note: 'TESTOV', sum: '100' }, device: 'Android · Chrome' });
      expect((await put(phone, '/api/devices/drafts/bad key!').send({ data: {} })).status).toBe(400);
      expect((await put(phone, '/api/devices/drafts/big').send({ data: { x: 'a'.repeat(70_000) } })).status).toBe(400);
      const other = await login('root@example.test', PW);
      expect((await get(other, '/api/devices/drafts/memo-new')).body.draft).toBeNull();   // черновики — только свои
      expect((await del(pc, '/api/devices/drafts/memo-new')).status).toBe(204);
      expect((await get(phone, '/api/devices/drafts/memo-new')).body.draft).toBeNull();
    } finally { spy.mockRestore(); }
  });
});
