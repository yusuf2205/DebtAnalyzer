import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Видимость договоров: менеджер видит только договоры, которые завёл сам (сайт или Telegram) или которые ему назначили.
 * Суперадмин, админ, финансы и просмотр видят все. Без права «Видит все договоры» недоступны импорт, сверка и изменения таблицы.
 */
process.env.LOGIN_RATE_LIMIT = '1000';
process.env.TRUST_PROXY_HOPS = '0';

let app: NestExpressApplication, prisma: PrismaClient;
const PW = 'StrongPassw0rd!x';
type S = { agent: ReturnType<typeof request.agent>; csrf: string; id: string };
async function login(email: string, password: string) {
  const agent = request.agent(app.getHttpServer());
  const r = await agent.post('/api/auth/login').send({ email, password });
  return { agent, csrf: r.body?.user?.csrfToken as string, status: r.status, body: r.body, id: r.body?.user?.id as string };
}
const post = (s: Pick<S, 'agent' | 'csrf'>, u: string) => s.agent.post(u).set('x-csrf-token', s.csrf);
const patch = (s: S, u: string) => s.agent.patch(u).set('x-csrf-token', s.csrf);
const get = (s: Pick<S, 'agent'>, u: string) => s.agent.get(u);
const uniq = () => randomUUID().slice(0, 8);
async function user(root: S, email: string, who: { role?: string; customRoleId?: string }): Promise<S> {
  const c = await post(root, '/api/users').send({ email, name: `Сотрудник ${email.split('@')[0]}`, ...who, password: PW });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const a = await login(email, PW); await post(a, '/api/auth/change-password').send({ current: PW, next: PW + '2' });
  const s = await login(email, PW + '2');
  return { agent: s.agent, csrf: s.csrf, id: c.body.id };
}

let root: S, admin: S, fin: S, viewer: S, mgrA: S, mgrB: S;
let sup: string;
const C: Record<'a' | 'b' | 'mine' | 'other' | 'free', string> = {} as never;
const today = new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  const { createApp } = await import('../src/app.factory');
  app = await createApp({ logger: false }); await app.init(); prisma = new PrismaClient();
  const r = await login('root@example.test', 'InitialPassw0rd!');
  if (r.status === 200) await post(r, '/api/auth/change-password').send({ current: 'InitialPassw0rd!', next: PW });
  const rr = await login('root@example.test', PW);
  expect(rr.status).toBe(200);
  root = rr;
  [admin, fin, viewer, mgrA, mgrB] = await Promise.all([
    user(root, `cs-adm-${uniq()}@example.test`, { role: 'ADMIN' }), user(root, `cs-fin-${uniq()}@example.test`, { role: 'FINANCE' }),
    user(root, `cs-view-${uniq()}@example.test`, { role: 'VIEWER' }), user(root, `cs-mgra-${uniq()}@example.test`, { role: 'MANAGER' }),
    user(root, `cs-mgrb-${uniq()}@example.test`, { role: 'MANAGER' }),
  ]);
  // Один поставщик — чтобы сравнивать только «свои» договоры теста
  sup = (await post(root, '/api/suppliers').send({ name: `TESTOV SCOPE ${uniq()} MChJ` })).body.id;
  const mk = async (s: S, number: string, executor?: string) => {
    const x = await post(s, '/api/contracts').send({ supplierId: sup, number, amount: '1000', currency: 'USD', ...(executor ? { executor } : {}) });
    expect(x.status, JSON.stringify(x.body)).toBe(201);
    return x.body.id as string;
  };
  C.a = await mk(mgrA, `SC-A-${uniq()}`, 'Менеджер А');            // завёл менеджер А
  C.b = await mk(mgrB, `SC-B-${uniq()}`, 'Менеджер Б');            // завёл менеджер Б
  C.other = await mk(root, `SC-OTHER-${uniq()}`, 'Иванов');         // чужой: есть исполнитель, завёл не менеджер
  C.free = await mk(root, `SC-FREE-${uniq()}`);                     // без исполнителя, завёл не менеджер — менеджерам не виден
  C.mine = C.a;
});
afterAll(async () => { await prisma.$disconnect(); await app.close(); });

const ids = async (s: S) => ((await get(s, `/api/contracts?supplierId=${sup}&pageSize=500`)).body.items as { id: string }[]).map((c) => c.id).sort();

describe('видимость договоров', () => {
  it('менеджер видит только свои; финансы, админ, просмотр и суперадмин — все, и видят, кто завёл', async () => {
    expect(await ids(mgrA)).toEqual([C.a]);
    expect(await ids(mgrB)).toEqual([C.b]);
    const list = (await get(fin, `/api/contracts?supplierId=${sup}&pageSize=500`)).body.items;
    expect(list.find((c: any) => c.id === C.a).createdBy).toMatchObject({ id: mgrA.id });
    expect((await get(mgrA, `/api/contracts?supplierId=${sup}&pageSize=500`)).body.items[0].createdBy).toBeUndefined();   // менеджеру — не нужно
    const all = [C.a, C.b, C.other, C.free].sort();
    for (const s of [root, admin, fin, viewer]) expect(await ids(s)).toEqual(all);
    expect((await prisma.contract.findUniqueOrThrow({ where: { id: C.a } })).createdById).toBe(mgrA.id);
  });

  it('чужой договор: карточка, правка, архив, документы — «не найден»; массовые действия его пропускают', async () => {
    expect((await get(mgrA, `/api/contracts/${C.b}`)).status).toBe(404);
    expect((await get(mgrA, `/api/contracts/${C.other}`)).status).toBe(404);
    expect((await get(mgrA, `/api/contracts/${C.a}`)).body).toMatchObject({ id: C.a, mine: true, seesAll: false, createdBy: { id: mgrA.id } });
    expect((await get(mgrA, `/api/contracts/${C.free}`)).status).toBe(404);
    expect((await patch(mgrA, `/api/contracts/${C.b}`).send({ goods: 'взлом' })).status).toBe(404);
    expect((await post(mgrA, `/api/contracts/${C.b}/archive`)).status).toBe(404);
    expect((await post(mgrA, `/api/contracts/${C.b}/documents`).attach('file', Buffer.from('%PDF-1.4 test'), 'x.pdf')).status).toBe(404);
    const bulk = await post(mgrA, '/api/contracts/bulk').send({ action: 'executor', ids: [C.a, C.b], executor: 'Менеджер А2' });
    expect(bulk.body).toEqual({ updated: 1, skipped: 1 });
    expect((await prisma.contract.findUniqueOrThrow({ where: { id: C.b } })).executor).toBe('Менеджер Б');
    // Карточка у того, кто видит всё, — с автором
    expect((await get(fin, `/api/contracts/${C.b}`)).body).toMatchObject({ createdBy: { id: mgrB.id }, mine: false, seesAll: true });
  });

  it('главная, отчёт, контрагент, календарь — только видимые договоры', async () => {
    const dash = async (s: S) => (await get(s, `/api/dashboard?supplierId=${sup}`)).body;
    expect((await dash(mgrA)).kpi.contracts).toBe(1);
    expect((await dash(fin)).kpi.contracts).toBe(4);
    expect((await dash(mgrA)).charts.dynamics).toEqual([]); expect((await dash(mgrA)).debtTrend).toBeNull();   // динамика всей компании — не для того, кто видит только свои
    const rep = await get(mgrA, `/api/reports/debt-by-contract?supplierId=${sup}`);
    if (rep.status === 200) expect(rep.body.rows.length).toBeLessThanOrEqual(1);
    const s = (await get(mgrA, `/api/suppliers/${sup}`)).body;
    expect(s.contracts.map((c: any) => c.id).sort()).toEqual([C.a]);
    const list = (await get(mgrA, `/api/suppliers?pageSize=500&status=ALL`)).body.items.find((x: any) => x.id === sup);
    expect(list.contracts).toBe(1);
    // Поставщик, у которого только чужие договоры, — не виден
    const sup2 = (await post(root, '/api/suppliers').send({ name: `TESTOV HIDDEN ${uniq()} MChJ` })).body.id;
    await post(root, '/api/contracts').send({ supplierId: sup2, number: `SC-H-${uniq()}`, amount: '5', currency: 'USD', executor: 'Иванов' });
    expect((await get(mgrA, `/api/suppliers/${sup2}`)).status).toBe(404);
    expect((await get(mgrA, `/api/suppliers?pageSize=500&status=ALL`)).body.items.some((x: any) => x.id === sup2)).toBe(false);
    // План на чужой договор — нельзя
    const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
    expect((await post(mgrA, '/api/calendar/plans').send({ contractId: C.other, year: y, month: m, week: 4, amount: '10' })).status).toBe(400);
    expect((await post(mgrA, '/api/calendar/plans').send({ contractId: C.a, year: y, month: m, week: 4, amount: '10' })).status).toBe(201);
    await post(root, '/api/calendar/plans').send({ contractId: C.other, year: y, month: m, week: 3, amount: '20' });
    const cal = (await get(mgrA, `/api/calendar/month?year=${y}&month=${m}&supplierId=${sup}`)).body;
    expect(JSON.stringify(cal)).not.toContain(C.other);
    expect(JSON.stringify((await get(fin, `/api/calendar/month?year=${y}&month=${m}&supplierId=${sup}`)).body)).toContain(C.other);
  });

  it('платежи и заявки по чужому договору: не видны и не создаются', async () => {
    const p = await post(root, '/api/payments').send({ contractId: C.other, paymentDate: today, amount: '10', idempotencyKey: randomUUID() });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect((await get(mgrA, `/api/payments/${p.body.id}`)).status).toBe(404);
    expect((await get(mgrA, `/api/payments?supplierId=${sup}`)).body.items.some((x: any) => x.id === p.body.id)).toBe(false);
    expect((await get(fin, `/api/payments?supplierId=${sup}`)).body.items.some((x: any) => x.id === p.body.id)).toBe(true);
    expect((await post(mgrA, '/api/payments').send({ contractId: C.other, paymentDate: today, amount: '10', idempotencyKey: randomUUID() })).status).toBe(400);
    const own = await post(mgrA, '/api/payments').send({ contractId: C.a, paymentDate: today, amount: '10', idempotencyKey: randomUUID() });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    const due = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
    expect((await post(mgrA, '/api/payment-requests').send({ contractId: C.other, amount: '5', dueDate: due })).status).toBe(400);
    const rq = await post(root, '/api/payment-requests').send({ contractId: C.other, amount: '5', dueDate: due });
    expect(rq.status, JSON.stringify(rq.body)).toBe(201);
    expect((await get(mgrA, '/api/payment-requests?limit=1000')).body.items.some((x: any) => x.id === rq.body.id)).toBe(false);
    expect((await post(mgrA, `/api/payment-requests/${rq.body.id}/cancel`)).status).toBe(404);
  });

  it('файл договора, заведённого другим: подсказок нет, создать дубль нельзя', async () => {
    const { MemosService } = await import('../src/memos/memos.service');
    const memos = app.get(MemosService);
    const number = (await prisma.contract.findUniqueOrThrow({ where: { id: C.other } })).number!;
    const me = { id: mgrA.id, permissions: ['contracts.view'] };
    const r = await memos.matchFileFor({ number }, me);
    expect(r.hits).toEqual([]);
    expect(r.hidden).toBe(1);
    expect((await memos.matchFileFor({ number }, { id: 'x', permissions: ['contracts.all'] })).hits.map((h) => h.id)).toEqual([C.other]);
    expect((await memos.botSearch(number, me)).some((c) => c.id === C.other)).toBe(false);
    expect((await memos.botSearch(number)).some((c) => c.id === C.other)).toBe(true);
  });

  it('договор без исполнителя (импорт, таблица) менеджеру не виден — и после того, как исполнитель проставлен', async () => {
    const free2 = (await post(root, '/api/contracts').send({ supplierId: sup, number: `SC-FREE2-${uniq()}`, amount: '7', currency: 'USD' })).body.id as string;
    expect((await get(mgrB, `/api/contracts/${free2}`)).status).toBe(404);
    expect((await patch(mgrB, `/api/contracts/${free2}`).send({ executor: 'Менеджер Б' })).status).toBe(404);
    expect((await patch(root, `/api/contracts/${free2}`).send({ executor: 'Менеджер Б' })).status).toBe(200);
    expect((await get(mgrB, `/api/contracts/${free2}`)).status).toBe(404);   // видимость — по тому, кто завёл, а не по исполнителю
    await prisma.contract.update({ where: { id: free2 }, data: { status: 'ARCHIVED' } });
  });

  it('админ назначает договор менеджеру: тот видит его у себя; снятие назначения скрывает; менеджер и финансы назначать не могут', async () => {
    const x = (await post(root, '/api/contracts').send({ supplierId: sup, number: `SC-ASSIGN-${uniq()}`, amount: '5', currency: 'USD' })).body.id as string;
    expect((await get(mgrB, `/api/contracts/${x}`)).status).toBe(404);
    const owners = await get(admin, '/api/contracts/owners');
    expect(owners.status).toBe(200);
    expect((owners.body as { id: string }[]).some((o) => o.id === mgrB.id)).toBe(true);
    expect((await get(mgrA, '/api/contracts/owners')).status).toBe(403);
    expect((await post(mgrA, '/api/contracts/bulk').send({ action: 'owner', ids: [C.a], ownerId: mgrB.id })).status).toBe(403);
    expect((await post(fin, '/api/contracts/bulk').send({ action: 'owner', ids: [x], ownerId: mgrB.id })).status).toBe(403);   // финансы без права правки договоров
    expect((await post(admin, '/api/contracts/bulk').send({ action: 'owner', ids: [x], ownerId: randomUUID() })).status).toBe(400);
    const r = await post(admin, '/api/contracts/bulk').send({ action: 'owner', ids: [x], ownerId: mgrB.id });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toEqual({ updated: 1, skipped: 0 });
    expect((await get(mgrB, `/api/contracts/${x}`)).status).toBe(200);
    const card = (await get(admin, `/api/contracts/${x}`)).body;
    expect(card.createdBy).toMatchObject({ id: mgrB.id });
    expect(await prisma.auditLog.count({ where: { action: 'contract.owner', entityId: x } })).toBe(1);
    expect((await post(admin, '/api/contracts/bulk').send({ action: 'owner', ids: [x], ownerId: null })).body).toEqual({ updated: 1, skipped: 0 });
    expect((await get(mgrB, `/api/contracts/${x}`)).status).toBe(404);
    await prisma.contract.update({ where: { id: x }, data: { status: 'ARCHIVED' } });
  });

  it('без права «Видит все договоры» нет импорта, сверки и изменений таблицы; настраиваемая роль — по галочке', async () => {
    const me = (await get(mgrA, '/api/auth/me')).body;
    const perms: string[] = me.user?.permissions ?? me.permissions;
    expect(perms).not.toContain('contracts.all');
    expect(perms).not.toContain('import.view');
    expect(perms).not.toContain('import.run');
    expect(perms).not.toContain('reconciliation.view');
    for (const p of ['reports.view', 'reports.export', 'fx.view', 'reconciliation.view']) expect(perms).not.toContain(p);   // в меню менеджера нет «Отчётов», «Курсов валют», «Сверки», «Качества данных», «Импорта»
    expect((await get(mgrA, '/api/reports')).status).toBe(403);
    expect((await get(mgrA, '/api/fx/rates')).status).toBe(403);
    expect((await get(mgrA, '/api/data-quality')).status).toBe(403);
    expect((await get(mgrA, '/api/imports')).status).toBe(403);
    expect((await get(mgrA, '/api/reconciliation')).status).toBe(403);
    for (const s of [fin, viewer, admin]) expect(((await get(s, '/api/auth/me')).body.user?.permissions ?? (await get(s, '/api/auth/me')).body.permissions)).toContain('contracts.all');
    // Настраиваемая роль без права — как менеджер; с правом — видит всё
    const narrow = await post(root, '/api/roles').send({ name: `Закупщик ${uniq()}`, permissions: ['contracts.view', 'contracts.manage', 'reconciliation.view'] });
    const wide = await post(root, '/api/roles').send({ name: `Бухгалтер ${uniq()}`, permissions: ['contracts.view', 'contracts.all', 'payments.view'] });
    expect(narrow.status, JSON.stringify(narrow.body)).toBe(201);
    expect(wide.status, JSON.stringify(wide.body)).toBe(201);
    const n = await user(root, `cs-n-${uniq()}@example.test`, { customRoleId: narrow.body.id });
    const w = await user(root, `cs-w-${uniq()}@example.test`, { customRoleId: wide.body.id });
    expect(await ids(n)).toEqual([]);   // без права «Видит все договоры» — только свои (здесь — ни одного)
    expect((await get(n, '/api/reconciliation')).status).toBe(403);
    expect(await ids(w)).toEqual([C.a, C.b, C.other, C.free].sort());
  });

  it('ссылка на Google Таблицу (полный реестр) доступна менеджеру; настройки Google — нет', async () => {
    const sid = `SCOPE${uniq()}TEST`.replace(/[^A-Za-z0-9]/g, '');
    const src = await prisma.googleSource.create({ data: { name: 'Реестр (тест)', url: `https://docs.google.com/spreadsheets/d/${sid}`, spreadsheetId: sid, mode: 'PUBLIC', sheetName: 'Лист1', planYear: 2026, createdById: (await prisma.user.findUniqueOrThrow({ where: { email: 'root@example.test' } })).id } });
    try {
      const r = await get(mgrA, '/api/google/sheet-links');
      expect(r.status).toBe(200);
      expect(r.body).toContainEqual({ name: 'Реестр (тест)', url: `https://docs.google.com/spreadsheets/d/${sid}/edit` });
      expect((await get(mgrA, '/api/google/sources')).status).toBe(403);
    } finally { await prisma.googleSource.delete({ where: { id: src.id } }); }
  });

  it('акт сверки: менеджер смотрит и скачивает по видимому контрагенту — в акте все договоры с ним; чужой контрагент — «не найден»', async () => {
    const r = await get(mgrA, `/api/reports/statement/${sup}?status=ALL`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const full = await get(viewer, `/api/reports/statement/${sup}?status=ALL`);
    expect(r.body.rows.length).toBe(full.body.rows.length);   // и договоры других сотрудников: акт — документ для контрагента
    expect(r.body.rows.length).toBeGreaterThan((await ids(mgrA)).length);
    const pdf = await get(mgrA, `/api/reports/statement/${sup}/export?format=pdf&status=ALL`);
    expect(pdf.status).toBe(200);
    expect(String(pdf.headers['content-type'])).toContain('pdf');
    expect((await get(mgrA, `/api/reports/statement/${sup}/export?format=xlsx`)).status).toBe(200);
    expect((await get(mgrA, `/api/reports/supplier-statement?supplierId=${sup}`)).status).toBe(403);   // раздел «Отчёты» по-прежнему закрыт
    // контрагент только с чужими договорами — менеджеру не виден
    const sup2 = (await post(root, '/api/suppliers').send({ name: `TESTOV HIDDEN ${uniq()} MChJ` })).body.id;
    expect((await post(root, '/api/contracts').send({ supplierId: sup2, number: `SC-H-${uniq()}`, amount: '10', currency: 'USD', executor: 'Иванов' })).status).toBe(201);
    expect((await get(mgrA, `/api/reports/statement/${sup2}`)).status).toBe(404);
    expect((await get(mgrA, `/api/reports/statement/${sup2}/export?format=pdf`)).status).toBe(404);
    expect((await get(viewer, `/api/reports/statement/${sup2}`)).status).toBe(200);
  });
});
