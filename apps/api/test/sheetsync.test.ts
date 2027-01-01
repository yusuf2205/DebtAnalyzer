import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GoogleSyncService } from '../src/google/google-sync.service';
import { LiveSyncService } from '../src/sheetsync/live-sync.service';
import { pushKickIdle } from '../src/sheetsync/push-kick.interceptor';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Лимит входа читается при загрузке модулей: задаём ДО динамического импорта приложения (security.test оставляет в окружении свои значения).
process.env.LOGIN_RATE_LIMIT = '1000';
process.env.TRUST_PROXY_HOPS = '0';

let app: NestExpressApplication, prisma: PrismaClient;
const PW = 'StrongPassw0rd!x';
type S = { agent: ReturnType<typeof request.agent>; csrf: string };
async function login(email: string, password: string): Promise<S & { status: number; body: any }> {
  const agent = request.agent(app.getHttpServer());
  const r = await agent.post('/api/auth/login').send({ email, password });
  return { agent, csrf: r.body?.user?.csrfToken, status: r.status, body: r.body };
}
const post = (s: S, u: string) => s.agent.post(u).set('x-csrf-token', s.csrf);
const patch = (s: S, u: string) => s.agent.patch(u).set('x-csrf-token', s.csrf);
const del = (s: S, u: string) => s.agent.delete(u).set('x-csrf-token', s.csrf);
const get = (s: S, u: string) => s.agent.get(u);
/** Создаёт пользователя (встроенной или настраиваемой ролью) и проводит его через обязательную смену пароля. */
async function user(admin: S, email: string, who: { role?: string; customRoleId?: string }) {
  const c = await post(admin, '/api/users').send({ email, name: email.split('@')[0], ...who, password: PW });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const a = await login(email, PW); await post(a, '/api/auth/change-password').send({ current: PW, next: PW + '2' });
  return { ...(await login(email, PW + '2')), id: c.body.id as string };
}
const uniq = () => randomUUID().slice(0, 8);
let admin: S, adm: S & { id: string }, mgr: S, fin: S, viewer: S;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  const { createApp } = await import('../src/app.factory');
  app = await createApp({ logger: false }); await app.init(); prisma = new PrismaClient();
  const r = await login('root@example.test', 'InitialPassw0rd!');
  if (r.status === 200) await post(r, '/api/auth/change-password').send({ current: 'InitialPassw0rd!', next: PW });
  const root = await login('root@example.test', PW);
  expect(root.status, JSON.stringify(root.body)).toBe(200);
  admin = root;
  adm = await user(admin, `rl-admin-${uniq()}@example.test`, { role: 'ADMIN' });
  mgr = await user(admin, `rl-mgr-${uniq()}@example.test`, { role: 'MANAGER' });
  fin = await user(admin, `sc-fin-${uniq()}@example.test`, { role: 'FINANCE' }); viewer = await user(admin, `sc-view-${uniq()}@example.test`, { role: 'VIEWER' });
});
afterAll(async () => { await prisma.$disconnect(); await app.close(); });

const mkRole = (s: S, name: string, permissions: string[], description?: string) => post(s, '/api/roles').send({ name, permissions, description });

// ---------- имитация Google Sheets с изменяемой сеткой ----------
const SHEET_ID = 'LIVESHEETID1234567890123';
const HEAD = ['', '№', 'Проект', 'Номер контракта', 'Наименование контрагента', 'Наименования товара', 'Сумма контракта', 'Оплачено', 'Остаток суммы (ДОЛГ)', 'Валюта', 'Исполнитель'];
const COL: Record<string, number> = { project: 3, number: 4, supplier: 5, goods: 6, amount: 7, paid: 8, debt: 9, currency: 10, executor: 11, w1: 12, w2: 13 }; // номера столбцов с 1
// недельные колонки: строка 3 — месяц, строка 4 — W1/W2 (декабрь)
const grid = new Map<number, Map<number, string | number>>(); // строка -> (столбец -> значение)
const writes: { range: string; value: unknown }[] = [];
const formulas = new Set<string>(); // «строка:столбец» — ячейки с формулой
const paints: { row: number; sheetId: number; color: unknown }[] = []; // заливка строк (spreadsheets:batchUpdate)
const bg = new Map<number, unknown>(); // фактическая заливка строк в «таблице»
let readCount = 0;
const put = (r: number, c: number, v: string | number | null) => { const row = grid.get(r) ?? new Map(); if (v === null || v === '') row.delete(c); else row.set(c, v); grid.set(r, row); };
const cell = (r: number, c: number) => grid.get(r)?.get(c);
function resetGrid(rows: { sup: string; no: string; amount: number; paid: number; cur: string; project?: string; exec?: string; w1?: number }[]) {
  grid.clear(); writes.length = 0; formulas.clear(); paints.length = 0; bg.clear();
  HEAD.forEach((h, i) => h && put(5, i + 1, h));
  put(3, COL.w1, 'Декабрь'); put(3, COL.w2, 'Декабрь'); put(4, COL.w1, 'W1'); put(4, COL.w2, 'W2');
  rows.forEach((x, i) => {
    const r = 6 + i;
    put(r, 2, i + 1); put(r, COL.project, x.project ?? 'Проект'); put(r, COL.number, x.no); put(r, COL.supplier, x.sup); put(r, COL.goods, 'Кабель');
    put(r, COL.amount, x.amount); put(r, COL.paid, x.paid); put(r, COL.debt, x.amount - x.paid || null); put(r, COL.currency, x.cur);
    if (x.exec) put(r, COL.executor, x.exec); if (x.w1) put(r, COL.w1, x.w1);
  });
}
const cellJson = (v: string | number | undefined) => (v === undefined ? {} : typeof v === 'number' ? { effectiveValue: { numberValue: v } } : { effectiveValue: { stringValue: v } });
function gridJson() {
  const maxR = Math.max(0, ...grid.keys()), maxC = 14;
  const rowData = Array.from({ length: maxR }, (_, i) => ({ values: Array.from({ length: maxC }, (_, c) => ({ ...cellJson(cell(i + 1, c + 1)), ...(formulas.has(`${i + 1}:${c + 1}`) ? { userEnteredValue: { formulaValue: `=G${i + 1}-H${i + 1}` } } : {}) })) }));
  return { properties: { title: 'Живой реестр' }, sheets: [{ properties: { sheetId: 1, title: 'Реестр договоров' }, data: [{ startRow: 0, startColumn: 0, rowData }] }] };
}
const colNum = (letters: string) => letters.split('').reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0);

let server: Server;
beforeAll(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (u.pathname === '/token' && req.method === 'POST') {
        const p = new URLSearchParams(body);
        const idt = 'x.' + Buffer.from(JSON.stringify({ email: 'owner@gmail.test' })).toString('base64url') + '.y';
        res.writeHead(200, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify(p.get('grant_type') === 'refresh_token' ? { access_token: 'AT-REFRESHED' } : { access_token: 'AT', refresh_token: 'RT-SECRET-123', id_token: idt, scope: `openid email https://www.googleapis.com/auth/spreadsheets` }));
      }
      if (u.pathname === `/spreadsheets/d/${SHEET_ID}/export`) { res.writeHead(200, { 'content-type': 'text/html' }); return void res.end('<html>Sign in</html>'); }
      if (u.pathname === `/v4/spreadsheets/${SHEET_ID}` && req.method === 'GET' && u.searchParams.get('ranges')) {
        const m = /!([A-Z]+)(\d+):[A-Z]+(\d+)$/.exec(u.searchParams.get('ranges')!)!;
        const from = Number(m[2]), to = Number(m[3]);
        const rowData = Array.from({ length: to - from + 1 }, (_, i) => { const c = bg.get(from + i); return c ? { values: [{ userEnteredFormat: { backgroundColor: c } }] } : {}; });
        res.writeHead(200, { 'content-type': 'application/json' }); return void res.end(JSON.stringify({ sheets: [{ data: [{ startRow: from - 1, rowData }] }] }));
      }
      if (u.pathname === `/v4/spreadsheets/${SHEET_ID}` && req.method === 'GET') { readCount++; res.writeHead(200, { 'content-type': 'application/json' }); return void res.end(JSON.stringify(gridJson())); }
      if (u.pathname === `/v4/spreadsheets/${SHEET_ID}/values:batchUpdate` && req.method === 'POST') {
        if (!String(req.headers.authorization).startsWith('Bearer ')) { res.writeHead(401); return void res.end('{}'); }
        const j = JSON.parse(body);
        for (const d of j.data) {
          const m = /!([A-Z]+)(\d+)$/.exec(d.range)!;
          put(Number(m[2]), colNum(m[1]!), d.values[0][0]); writes.push({ range: d.range, value: d.values[0][0] });
        }
        res.writeHead(200, { 'content-type': 'application/json' }); return void res.end('{"totalUpdatedCells":1}');
      }
      if (u.pathname === `/v4/spreadsheets/${SHEET_ID}:batchUpdate` && req.method === 'POST') {
        for (const q of JSON.parse(body).requests) {
          const rc = q.repeatCell;
          paints.push({ row: rc.range.startRowIndex + 1, sheetId: rc.range.sheetId, color: rc.cell.userEnteredFormat.backgroundColor ?? null });
          if (rc.cell.userEnteredFormat.backgroundColor) bg.set(rc.range.startRowIndex + 1, rc.cell.userEnteredFormat.backgroundColor); else bg.delete(rc.range.startRowIndex + 1);
        }
        res.writeHead(200, { 'content-type': 'application/json' }); return void res.end('{}');
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  // лента изменений общая для всей базы: записи других файлов (Google, импорт) не должны попадать в проверки этого
  await prisma.sheetChange.deleteMany({}); await prisma.googleSource.deleteMany({}); await prisma.googleCredential.deleteMany({});
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [k, v] of Object.entries({ GOOGLE_DOCS_BASE: base, GOOGLE_API_BASE: base, GOOGLE_TOKEN_URL: `${base}/token`, GOOGLE_AUTH_URL: `${base}/auth`, GOOGLE_CLIENT_ID: 'client-id.apps.test', GOOGLE_CLIENT_SECRET: 'client-secret', GOOGLE_REDIRECT_URI: 'http://localhost:3000/api/google/oauth/callback', TOKEN_ENCRYPTION_KEY: 'unit-test-encryption-key-0123456789abcdef' })) { saved[k] = process.env[k]; process.env[k] = v; }
});
afterAll(async () => {
  // не оставляем подключения и источники: другие тесты Google рассчитывают на чистое состояние
  await prisma.sheetChange.deleteMany({}); await prisma.googleSource.deleteMany({ where: { spreadsheetId: SHEET_ID } }); await prisma.googleCredential.deleteMany({});
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise((r) => server.close(r));
});

const put2 = (s: S, u: string) => s.agent.put(u).set('x-csrf-token', s.csrf);
const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=0`;
let sourceId: string;
// фоновая запись (через 1,5 с после правок через API) не должна пересекаться с явной синхронизацией теста
const sync = async () => { await pushKickIdle(); const r = await app.get(GoogleSyncService).sync(sourceId, { id: 'sys', email: 'test' }, null); await pushKickIdle(); return r; };
const contractBy = (no: string) => prisma.contract.findFirstOrThrow({ where: { number: no } });
const changes = async (q = '') => (await admin.agent.get(`/api/sheet-sync/changes?limit=200${q}`)).body;

describe('живая синхронизация: таблица → приложение', () => {
  it('подключение с правом записи; первый импорт остаётся за человеком; дальше изменения применяются сами', async () => {
    resetGrid([
      { sup: 'LV-ALPHA LLC', no: 'Л-1 от 01.03.2026', amount: 1000, paid: 200, cur: 'USD', exec: 'Иван', w1: 300 },
      { sup: 'LV-BETA MCHJ', no: 'Л-2 от 02.03.2026', amount: 5000000, paid: 0, cur: 'UZS' },
    ]);
    const start = await admin.agent.get('/api/google/oauth/start?write=1');
    expect(new URL(start.body.url).searchParams.get('scope')).toContain('https://www.googleapis.com/auth/spreadsheets');
    expect(new URL(start.body.url).searchParams.get('scope')).not.toContain('readonly');
    const state = new URL(start.body.url).searchParams.get('state')!;
    expect((await admin.agent.get(`/api/google/oauth/callback?code=abc&state=${state}`)).headers.location).toBe('/google?connected=1');
    expect((await admin.agent.get('/api/google/status')).body.connection.canWrite).toBe(true);

    const r = await post(admin, '/api/google/sources').send({ url, sheetName: 'Реестр договоров', planYear: 2026, autoSync: true, intervalMinutes: 1, liveSync: true });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    sourceId = r.body.source.id;
    expect(r.body.source).toMatchObject({ liveSync: true, autoSync: true, intervalMinutes: 1, writeBack: false });
    expect(r.body.sync.applied).toBeUndefined();           // первая синхронизация — предпросмотр, договоров ещё нет
    expect(await prisma.contract.count({ where: { number: { startsWith: 'Л-' } } })).toBe(0);
    const commit = await post(admin, `/api/imports/${r.body.sync.batchId}/commit`).send({ planYear: 2026, confirm: true });
    expect(commit.status, JSON.stringify(commit.body)).toBe(201);
    expect(await prisma.contract.count({ where: { number: { startsWith: 'Л-' } } })).toBe(2);
    expect((await changes()).items).toHaveLength(0);
  });

  it('правка в таблице (исполнитель, сумма, оплата, план) сразу видна в приложении и в ленте изменений; чужие правки приложения не затираются', async () => {
    put(6, COL.executor, 'Пётр'); put(6, COL.amount, 1500); put(6, COL.debt, 1300); put(6, COL.paid, 200); put(6, COL.w2, 120);
    // пока в таблице правят — в приложении кто-то поменял проект (и это ещё не дошло до таблицы)
    await patch(admin, `/api/contracts/${(await contractBy('Л-1 от 01.03.2026')).id}`).send({ project: 'Проект из приложения' });
    const res = await sync();
    expect(res.applied).toBe(true);
    const c = await contractBy('Л-1 от 01.03.2026');
    expect(c).toMatchObject({ executor: 'Пётр', project: 'Проект из приложения' });   // таблица победила только там, где её меняли
    expect(c.amount.toFixed(2)).toBe('1500.00');
    expect((await prisma.planEntry.findFirstOrThrow({ where: { contractId: c.id, month: 12, week: 2 } })).amount.toFixed(2)).toBe('120.00');
    const feed = (await changes('&unseen=1')).items;
    const fields = feed.map((x: any) => `${x.kind}:${x.field}`);
    expect(fields).toEqual(expect.arrayContaining(['FIELD:Исполнитель', 'FIELD:Сумма договора', 'PLAN:План дек W2']));
    expect(feed.find((x: any) => x.field === 'Исполнитель')).toMatchObject({ fromValue: 'Иван', toValue: 'Пётр', contractNo: 'Л-1 от 01.03.2026', supplierName: 'LV-ALPHA LLC' });
    expect(feed.every((x: any) => x.contractId === c.id)).toBe(true);
    expect((await prisma.auditLog.count({ where: { action: 'sheet.apply', entityId: c.id } }))).toBe(1);
  });

  it('прирост «Оплачено» сопоставляется с платежом приложения (без двойного учёта); новая строка и удалённая строка попадают в ленту', async () => {
    const c = await contractBy('Л-2 от 02.03.2026');
    const p = await post(admin, '/api/payments').send({ contractId: c.id, paymentDate: new Date().toISOString().slice(0, 10), amount: '1000000', idempotencyKey: randomUUID(), submit: true });
    expect((await post(fin, `/api/payments/${p.body.id}/approve`).send({})).status).toBe(201);
    const debtBefore = Number((await admin.agent.get(`/api/contracts/${c.id}`)).body.debt);
    put(7, COL.paid, 1000000); put(7, COL.debt, 4000000);                              // бухгалтер внёс ту же оплату в таблицу
    put(8, 2, 3); put(8, COL.project, 'Новый'); put(8, COL.number, 'Л-3 от 03.03.2026'); put(8, COL.supplier, 'LV-GAMMA LLC'); put(8, COL.goods, 'Кабель'); put(8, COL.amount, 700); put(8, COL.paid, 0); put(8, COL.debt, 700); put(8, COL.currency, 'USD');
    await sync();
    const after = await admin.agent.get(`/api/contracts/${c.id}`);
    expect(Number(after.body.debt)).toBe(debtBefore);                                 // долг не изменился: платёж не учтён дважды
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: p.body.id } })).reflectedInOpening).toBe(true);
    const feed = (await changes()).items;
    expect(feed.find((x: any) => x.kind === 'PAID' && x.contractNo === 'Л-2 от 02.03.2026')?.note).toMatch(/сопоставлено с платежами приложения/);
    expect(feed.find((x: any) => x.kind === 'ROW_ADDED')).toMatchObject({ contractNo: 'Л-3 от 03.03.2026' });
    expect(await prisma.contract.count({ where: { number: 'Л-3 от 03.03.2026' } })).toBe(1);
    // удаляем строку 8 из таблицы — договор в приложении остаётся, а событие фиксируется
    grid.delete(8);
    await sync();
    expect((await changes()).items.some((x: any) => x.kind === 'ROW_REMOVED' && x.contractNo === 'Л-3 от 03.03.2026')).toBe(true);
    expect((await contractBy('Л-3 от 03.03.2026')).status).toBe('ACTIVE');
  });

  it('повторная синхронизация без правок ничего не меняет; право sheets.changes: только SUPER_ADMIN, остальным — 403, пока не выдано', async () => {
    const n = (await changes()).items.length;
    await sync();
    expect((await changes()).items).toHaveLength(n);
    expect((await get(fin, '/api/sheet-sync/changes')).status).toBe(403);
    expect((await get(mgr, '/api/sheet-sync/changes/count')).status).toBe(403);
    const role = (await mkRole(admin, `Видит таблицу ${uniq()}`, ['sheets.changes', 'contracts.view', 'contracts.all'])).body;
    const u = await user(admin, `sc-${uniq()}@example.test`, { customRoleId: role.id });
    expect((await get(u, '/api/sheet-sync/changes?unseen=1')).status).toBe(200);
    expect((await get(u, '/api/sheet-sync/changes/count')).body.unseen).toBeGreaterThan(0);
    // отметка «просмотрено»
    const c = await contractBy('Л-1 от 01.03.2026');
    const seen = await post(u, '/api/sheet-sync/changes/seen').send({ contractId: c.id });
    expect(seen.body.updated).toBeGreaterThan(0);
    expect((await get(u, `/api/sheet-sync/changes?unseen=1&contractId=${c.id}`)).body.items).toHaveLength(0);
  });

  it('версия данных меняется при любой правке — открытые экраны обновляются сами', async () => {
    const v1 = (await get(viewer, '/api/sheet-sync/version')).body.v;
    await patch(admin, `/api/contracts/${(await contractBy('Л-1 от 01.03.2026')).id}`).send({ executor: 'Мария' });
    const v2 = (await get(viewer, '/api/sheet-sync/version')).body.v;
    // версия: «номер записи журнала[.время последнего уведомления]» — номер журнала растёт при любой правке
    expect(BigInt(v2.split('.')[0])).toBeGreaterThan(BigInt(v1.split('.')[0]));
  });

  it('данные загружены файлом, таблица подключена позже: файл той же таблицы становится базой, изменения применяются сами; чужой файл с тем же листом — нет', async () => {
    const live = app.get(LiveSyncService);
    const src = await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } });
    const batches = await prisma.importBatch.findMany({ where: { sourceId, status: 'COMMITTED' }, orderBy: { committedAt: 'desc' } });
    expect(batches.length).toBeGreaterThan(1);
    const [cur, ...older] = batches;
    // как будто прежние версии были загружены файлом, а не через этот источник
    await prisma.importBatch.updateMany({ where: { id: { in: older.map((b) => b.id) } }, data: { sourceId: null } });
    try {
      expect((await live.findBase(src, cur!.id))?.id).toBe(older[0]!.id);
      // тот же лист, но другая таблица (строки не совпадают) — базой не становится, первый импорт остаётся за человеком
      const other = await prisma.importBatch.create({ data: { status: 'COMMITTED', committedAt: new Date(), sheetName: src.sheetName, filename: 'чужой.xlsx', fileSha256: uniq(), filePath: '', createdById: older[0]!.createdById } });
      await prisma.importRow.createMany({ data: ['A', 'B', 'C', 'D'].map((k, i) => ({ batchId: other.id, rowNumber: i + 2, status: 'OK', data: { identityKey: `чужой-${k}`, status: 'OK', rowNumber: i + 2 } } as any)) });
      expect(await live.findBase(src, cur!.id)).toBeNull();
      await prisma.importBatch.delete({ where: { id: other.id } });
    } finally {
      await prisma.importBatch.updateMany({ where: { id: { in: older.map((b) => b.id) } }, data: { sourceId } });
    }
  });
});

describe('живая синхронизация: приложение → таблица', () => {
  it('запись требует права записи и включённой живой синхронизации; оплаты — отдельный выключатель', async () => {
    expect((await patch(mgr, `/api/google/sources/${sourceId}`).send({ writeBack: true })).status).toBe(403);
    expect((await patch(admin, `/api/google/sources/${sourceId}`).send({ writePaid: true })).status).toBe(400);   // без записи — нельзя
    const ok = await patch(admin, `/api/google/sources/${sourceId}`).send({ writeBack: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ writeBack: true, writePaid: false });
    const off = await patch(admin, `/api/google/sources/${sourceId}`).send({ liveSync: false });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ liveSync: false, writeBack: false, writePaid: false });   // запись выключается вместе с живой синхронизацией
    expect((await patch(admin, `/api/google/sources/${sourceId}`).send({ writeBack: true })).status).toBe(400);     // запись без живой синхронизации запрещена
    expect((await patch(admin, `/api/google/sources/${sourceId}`).send({ liveSync: true, writeBack: true })).status).toBe(200);
  });

  it('правки договора и плана записываются в нужные ячейки; формулы и чужие значения не затираются; «эхо» не создаёт событий', async () => {
    const c = await contractBy('Л-1 от 01.03.2026');
    put(6, COL.debt, 1300);
    await patch(admin, `/api/contracts/${c.id}`).send({ project: 'Новый проект', goods: 'Кабель 4x16' });
    await post(admin, '/api/calendar/plans').send({ contractId: c.id, year: 2026, month: 12, week: 1, amount: '450' }).catch(() => null);
    await prisma.planEntry.updateMany({ where: { contractId: c.id, month: 12, week: 1, year: 2026 }, data: { amount: '450' } });
    writes.length = 0;
    const feedBefore = (await changes()).items.length;
    await sync();
    expect(cell(6, COL.project)).toBe('Новый проект');
    expect(cell(6, COL.goods)).toBe('Кабель 4x16');
    expect(cell(6, COL.w1)).toBe(450);
    expect(writes.length).toBeGreaterThanOrEqual(3);
    await sync();                                                                      // следующий такт: «эхо» нашей записи
    const echo = (await changes()).items;
    expect(echo.length, JSON.stringify(echo.slice(0, echo.length - feedBefore).map((x: any) => [x.kind, x.field, x.fromValue, x.toValue, x.note]))).toBe(feedBefore);   // чужих изменений нет
    expect(await prisma.auditLog.count({ where: { action: 'sheet.write' } })).toBeGreaterThan(0);
    // идемпотентность: ещё одна синхронизация ничего не пишет
    writes.length = 0; await sync(); expect(writes).toHaveLength(0);
    expect((await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } })).lastPush).toMatchObject({ written: 0 });
  });

  it('новый договор из приложения добавляется строкой в нужные колонки и затем «усыновляется» без дубля', async () => {
    const sup = (await post(admin, '/api/suppliers').send({ name: 'LV-DELTA LLC' })).body.id;
    await prisma.supplier.update({ where: { id: sup }, data: { taxId: '301999888' } });
    const made = await post(admin, '/api/contracts').send({ supplierId: sup, number: 'Л-9 от 09.03.2026', amount: '777', currency: 'EUR', openingPaid: '0', project: 'Из приложения', goods: 'Щит', executor: 'Сергей' });
    expect(made.status).toBe(201);
    // Ниже последнего договора — пустые строки с протянутой формулой «Остаток» (= 0): строку они не занимают
    const lastData = Math.max(...[...grid.entries()].filter(([, cells]) => cells.has(COL.number)).map(([r]) => r));
    for (let r = lastData + 1; r <= lastData + 30; r++) { put(r, COL.debt, 0); formulas.add(`${r}:${COL.debt}`); }
    writes.length = 0;
    await sync();
    const row = [...grid.entries()].find(([, cells]) => cells.get(COL.number) === 'Л-9 от 09.03.2026')?.[0];
    expect(row).toBe(lastData + 1);   // сразу после последнего договора, а не в самый низ листа
    expect(writes.some((w) => w.range.endsWith(`!I${row}`))).toBe(false);   // формулу «Остаток» не трогаем
    expect(grid.get(row!)!.get(COL.supplier)).toBe('LV-DELTA LLC\nИНН 301999888');   // как в соседних строках: название, ниже ИНН
    expect(grid.get(row!)!.get(COL.amount)).toBe(777);
    expect(grid.get(row!)!.get(COL.currency)).toBe('EUR');
    expect(grid.get(row!)!.get(COL.executor)).toBe('Сергей');
    await sync(); await sync();
    expect(await prisma.contract.count({ where: { number: 'Л-9 от 09.03.2026' } })).toBe(1);   // дубля нет
    const adopted = await contractBy('Л-9 от 09.03.2026');
    expect(adopted.sourceBatchId).not.toBeNull();
    // строка в таблице занята формулой — не перезаписываем
    put(6, COL.executor, null);

    // Несколько таблиц с записью: новый договор уходит строкой только в основную (подключённую первой), не в каждую
    const me = await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } });
    const older = await prisma.googleSource.create({ data: { name: 'Основная', url: 'https://docs.google.com/spreadsheets/d/OLDERSHEET0123456789xyz', spreadsheetId: 'OLDERSHEET0123456789xyz', mode: 'OAUTH', credentialId: me.credentialId, sheetName: 'X', planYear: me.planYear, writeBack: true, liveSync: true, createdById: me.createdById, createdAt: new Date(me.createdAt.getTime() - 86_400_000) } });
    try {
      const made2 = await post(admin, '/api/contracts').send({ supplierId: sup, number: 'Л-10 от 10.03.2026', amount: '10', currency: 'EUR', openingPaid: '0' });
      expect(made2.status).toBe(201);
      await sync();
      expect([...grid.values()].some((cells) => cells.get(COL.number) === 'Л-10 от 10.03.2026')).toBe(false);
    } finally {
      await prisma.googleSource.delete({ where: { id: older.id } });
    }
    await sync();
    expect([...grid.values()].some((cells) => cells.get(COL.number) === 'Л-10 от 10.03.2026')).toBe(true);   // основная снова эта — договор добавлен
  });

  it('шаблонный текст в пустых строках не мешает: новая строка — над блоком «Курс валют», копии под ним стираются, дублей нет', async () => {
    const sup = (await post(admin, '/api/suppliers').send({ name: 'ООО «LV-OMEGA» ИНН 301777666' })).body.id;
    const lastData = Math.max(...[...grid.entries()].filter(([, cells]) => cells.has(COL.number)).map(([r]) => r));
    formulas.add(`${lastData}:${COL.debt}`);                       // «Остаток» в строке договора — формула
    const NOTE = 14;
    for (let r = lastData + 1; r <= lastData + 5; r++) put(r, NOTE, 'Дата готовности производства:');   // шаблон в пустых строках
    const svc = lastData + 6;
    put(svc, 2, 'Курс валют на 20.08.2026'); put(svc + 1, 2, 'Доллар'); put(svc + 1, 3, 11850);
    const made = await post(admin, '/api/contracts').send({ supplierId: sup, number: 'Л-77 от 13.12.2026', amount: '30327080', currency: 'UZS', openingPaid: '0', project: 'Умумий' });
    expect(made.status).toBe(201);
    // Раньше программа записала его под итогами (там чтение строк не видит) — дважды
    for (const r of [svc + 3, svc + 4]) { put(r, COL.project, 'Умумий'); put(r, COL.number, 'Л-77 от 13.12.2026'); put(r, COL.supplier, 'ООО «LV-OMEGA» ИНН 301777666'); put(r, COL.amount, 30327080); put(r, COL.paid, 0); put(r, COL.currency, 'UZS'); }
    await prisma.contract.update({ where: { id: made.body.id }, data: { sourceRow: svc + 4 } });
    // запись выключали и включили снова — дата включения новее договора, но записанный не туда всё равно переносится
    const srcRow = await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } });
    await prisma.googleSource.update({ where: { id: sourceId }, data: { writeBackAt: new Date(Date.now() + 1000) } });
    writes.length = 0;
    await sync();
    const rows = [...grid.entries()].filter(([, cells]) => cells.get(COL.number) === 'Л-77 от 13.12.2026').map(([r]) => r);
    expect(rows).toEqual([lastData + 1]);                          // одна строка, сразу после последнего договора
    const r = lastData + 1;
    expect(cell(r, NOTE)).toBe('Дата готовности производства:'); // шаблон не тронут
    expect(cell(r, COL.supplier)).toBe('ООО «LV-OMEGA»\nИНН 301777666');   // ИНН — отдельной строкой, один раз
    expect(cell(r, COL.paid)).toBeUndefined();                      // ноль в «Оплачено» не пишем
    expect(formulas.has(`${r}:${COL.debt}`) || cell(r, COL.debt) === `=G${r}-H${r}`).toBe(true);   // «Остаток» — формула (протянута, если её не было)
    expect(cell(svc, 2)).toBe('Курс валют на 20.08.2026');          // блок курсов цел
    expect(cell(svc + 3, COL.number)).toBeUndefined(); expect(cell(svc + 4, COL.supplier)).toBeUndefined();
    // Следующие синхронизации ничего не добавляют
    await sync(); await sync();
    expect([...grid.values()].filter((cells) => cells.get(COL.number) === 'Л-77 от 13.12.2026')).toHaveLength(1);
    await prisma.googleSource.update({ where: { id: sourceId }, data: { writeBackAt: srcRow.writeBackAt } });
    // Свободных строк над итогами нет — договор не пишется под итоги, а пропускается с объяснением
    const full = await post(admin, '/api/contracts').send({ supplierId: sup, number: 'Л-78 от 13.12.2026', amount: '5', currency: 'UZS', openingPaid: '0' });
    for (let x = lastData + 2; x < svc; x++) put(x, COL.project, 'занято');
    await sync();
    expect([...grid.values()].some((cells) => cells.get(COL.number) === 'Л-78 от 13.12.2026')).toBe(false);
    expect(((await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } })).lastPush as any).skipped).toEqual(expect.arrayContaining([expect.objectContaining({ contract: 'Л-78 от 13.12.2026', reason: expect.stringMatching(/нет свободной строки до блока «Курс валют/) })]));
    expect(full.status).toBe(201);
    // убираем за собой: служебный блок, шаблон и занятые строки (следующие тесты считают строки листа)
    await prisma.contract.update({ where: { id: full.body.id }, data: { status: 'ARCHIVED' } });
    for (let x = lastData + 2; x <= svc + 4; x++) for (const cc of [2, 3, NOTE]) put(x, cc, null);
    put(lastData + 1, NOTE, null);
    await sync();
  });

  it('конфликт: если значение изменили и в таблице, и в приложении, побеждает таблица; запись оплат — только по отдельному выключателю и без двойного учёта', async () => {
    const c = await contractBy('Л-1 от 01.03.2026');
    put(6, COL.executor, 'Из таблицы');
    await patch(admin, `/api/contracts/${c.id}`).send({ executor: 'Из приложения' });
    await sync();
    const lastEv = (await changes()).items.slice(0, 3).map((x: any) => [x.field, x.fromValue, x.toValue]);
    expect((await contractBy('Л-1 от 01.03.2026')).executor, JSON.stringify(lastEv)).toBe('Из таблицы');
    expect(cell(6, COL.executor)).toBe('Из таблицы');

    // оплаты: выключено — подтверждённый платёж в таблицу не пишется
    const p = await post(admin, '/api/payments').send({ contractId: c.id, paymentDate: new Date().toISOString().slice(0, 10), amount: '100', idempotencyKey: randomUUID(), submit: true });
    await post(fin, `/api/payments/${p.body.id}/approve`).send({});
    const paidBefore = cell(6, COL.paid);
    await sync();
    expect(cell(6, COL.paid)).toBe(paidBefore);
    const debtApp = Number((await admin.agent.get(`/api/contracts/${c.id}`)).body.debt);
    expect((await patch(admin, `/api/google/sources/${sourceId}`).send({ writePaid: true })).status).toBe(200);
    await sync();
    expect(cell(6, COL.paid)).toBe(Number(paidBefore) + 100);                          // «Оплачено» в таблице выросло на сумму платежа
    expect(Number((await admin.agent.get(`/api/contracts/${c.id}`)).body.debt)).toBe(debtApp);     // долг в приложении не изменился: двойного учёта нет
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: p.body.id } })).reflectedInOpening).toBe(true);
    await sync(); await sync();
    expect(cell(6, COL.paid)).toBe(Number(paidBefore) + 100);                          // повторно не растёт
    expect(Number((await admin.agent.get(`/api/contracts/${c.id}`)).body.debt)).toBe(debtApp);
    // сторно платежа убирает сумму из таблицы
    const rev = await post(fin, `/api/payments/${p.body.id}/reverse`).send({ reason: 'ошибочный платёж' });
    expect(rev.status).toBe(201);
    await sync();
    expect(cell(6, COL.paid)).toBe(paidBefore);
    expect(Number((await admin.agent.get(`/api/contracts/${c.id}`)).body.debt)).toBe(debtApp + 100);
  });

  it('строки договоров закрашиваются по оплате: зелёная — оплачен, жёлтая — частично; перекрашивается только изменившееся', async () => {
    const GREEN = { red: 0.851, green: 0.918, blue: 0.827 }, YELLOW = { red: 1, green: 0.949, blue: 0.8 };
    const colorOf = (row: number) => [...paints].reverse().find((p) => p.row === row)?.color;
    await sync();
    const c = await contractBy('Л-1 от 01.03.2026');
    const st = (await admin.agent.get(`/api/contracts/${c.id}`)).body;
    expect(st.state).toBe('PARTIAL');
    expect(c.sourceRow).toBe(6);
    expect(colorOf(6)).toEqual(YELLOW);                                                    // оплачен частично — жёлтая
    expect(paints.every((p) => p.sheetId === 1)).toBe(true);                               // нужный лист
    paints.length = 0; await sync(); expect(paints).toHaveLength(0);                       // без изменений ничего не перекрашивается
    // оплатили остаток — строка становится зелёной
    const p = await post(admin, '/api/payments').send({ contractId: c.id, paymentDate: new Date().toISOString().slice(0, 10), amount: st.debt, idempotencyKey: randomUUID(), submit: true });
    await post(fin, `/api/payments/${p.body.id}/approve`).send({});
    await sync();
    expect(colorOf(6)).toEqual(GREEN);
    expect((await admin.agent.get(`/api/contracts/${c.id}`)).body.state).toBe('PAID');
    // сторно — снова жёлтая
    await post(fin, `/api/payments/${p.body.id}/reverse`).send({ reason: 'ошибка' });
    await sync();
    expect(colorOf(6)).toEqual(YELLOW);
    // в таблице заливку сбросили (вставили значения, очистили формат) — при следующей синхронизации строка закрашивается снова
    bg.delete(6); paints.length = 0;
    await sync();
    expect(colorOf(6)).toEqual(YELLOW);
    // чужую заливку неоплаченной строки не трогаем
    const c2 = await contractBy('Л-9 от 09.03.2026');
    expect((await admin.agent.get(`/api/contracts/${c2.id}`)).body.state).toBe('UNPAID');
    bg.set(c2.sourceRow!, { red: 0.5, green: 0.7, blue: 0.9 }); paints.length = 0;
    await sync();
    expect(paints.some((x) => x.row === c2.sourceRow)).toBe(false);
  });

  it('строка договора из приложения находится, даже если сумму в ней поменяли сразу после записи; дубль не создаётся, цвет — по новой сумме', async () => {
    const sup = (await post(admin, '/api/suppliers').send({ name: 'LV-OMEGA LLC' })).body.id;
    const made = await post(admin, '/api/contracts').send({ supplierId: sup, number: 'Л-77 от 07.07.2026', amount: '500', currency: 'USD', openingPaid: '0', project: 'P', goods: 'G', executor: 'E' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await sync();
    const c = await prisma.contract.findUniqueOrThrow({ where: { id: made.body.id } });
    expect(c.sourceRow).toBeTruthy();
    // бухгалтер исправил сумму и отметил оплату полностью — до того, как приложение «узнало» строку
    put(c.sourceRow!, COL.amount, 650); put(c.sourceRow!, COL.paid, 650);
    await sync();
    const after = await prisma.contract.findUniqueOrThrow({ where: { id: made.body.id } });
    expect(after.sourceBatchId).not.toBeNull();
    expect(after.amount.toFixed(2)).toBe('650.00');
    expect(await prisma.contract.count({ where: { number: 'Л-77 от 07.07.2026' } })).toBe(1);
    await sync();
    expect(bg.get(c.sourceRow!)).toEqual({ red: 0.851, green: 0.918, blue: 0.827 });   // оплачен полностью — зелёная
  });

  it('защита: массовая запись (больше 200 ячеек) без подтверждения администратора не выполняется', async () => {
    writes.length = 0;
    const sup = (await post(admin, '/api/suppliers').send({ name: 'LV-MASS LLC' })).body.id;
    for (let i = 0; i < 45; i++) await prisma.contract.create({ data: { supplierId: sup, number: `Л-M${i}`, amount: '100', currency: 'USD', openingPaid: '0', identityKey: `app|mass|${i}`, project: 'P', goods: 'G', executor: 'E' } });
    await sync();
    const lp: any = (await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } })).lastPush;
    expect(lp.blocked).toMatchObject({ limit: 200 });
    expect(lp.blocked.planned).toBeGreaterThan(200);
    expect(writes).toHaveLength(0);
    expect((await post(mgr, `/api/sheet-sync/sources/${sourceId}/run`).send({ force: true })).status).toBe(403);
    const forced = await post(admin, `/api/sheet-sync/sources/${sourceId}/run`).send({ force: true });
    expect(forced.status, JSON.stringify(forced.body)).toBe(201);
    expect(writes.length).toBeGreaterThan(200);
    expect((await prisma.auditLog.count({ where: { action: 'sheet.push_force' } }))).toBe(1);
    await prisma.contract.deleteMany({ where: { number: { startsWith: 'Л-M' } } });
  });
});

describe('качество данных, действия журнала, сигнал из таблицы, уведомления', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Ждём, пока закончится фоновая синхронизация (запись после правок через API запускается сама через 1,5 с). */
  const idle = () => pushKickIdle();
  let nocurRow = 0;

  it('строка без валюты: видна в «Качестве данных», валюта выбирается одним действием, договор создаётся, валюта уходит в таблицу и запоминается', async () => {
    await idle();
    nocurRow = 300;   // далеко ниже: дописываемые приложением строки идут после последней заполненной
    put(nocurRow, 2, 99); put(nocurRow, COL.project, 'Проект'); put(nocurRow, COL.number, 'Л-NC от 05.03.2026'); put(nocurRow, COL.supplier, 'LV-NOCUR LLC'); put(nocurRow, COL.goods, 'Кабель');
    put(nocurRow, COL.amount, 900); put(nocurRow, COL.paid, 0); put(nocurRow, COL.debt, 900);
    await sync();
    expect(await prisma.contract.count({ where: { number: 'Л-NC от 05.03.2026' } })).toBe(0);
    const dq = (await get(admin, '/api/data-quality')).body;
    const b = dq.blocked.find((x: any) => x.contractNo === 'Л-NC от 05.03.2026');
    expect(b).toMatchObject({ currencyFixable: true, rowNumber: nocurRow, amount: '900.00' });
    expect((await get(viewer, '/api/data-quality/summary')).body.blockedFixable).toBeGreaterThanOrEqual(1);

    const body = { batchId: b.batchId, rowNumber: nocurRow, currency: 'USD' };
    expect((await post(viewer, '/api/data-quality/currency').send(body)).status).toBe(403);
    expect((await post(mgr, '/api/data-quality/currency').send(body)).status).toBe(403);      // создаёт договор — нужно право сохранять импорт
    const r = await post(admin, '/api/data-quality/currency').send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const c = await contractBy('Л-NC от 05.03.2026');
    expect(c.id).toBe(r.body.contractId);
    expect(c.currency).toBe('USD'); expect(c.amount.toFixed(2)).toBe('900.00');
    expect((await post(admin, '/api/data-quality/currency').send(body)).status).toBe(409);   // повторно — строка уже загружена

    await idle(); await sync();
    expect(cell(nocurRow, COL.currency)).toBe('USD');                                       // запись «приложение → таблица» дописала валюту
    await sync();
    expect(await prisma.contract.count({ where: { number: 'Л-NC от 05.03.2026' } })).toBe(1);  // без дублей

    // даже если валюту в таблице снова стёрли — выбранная вручную валюта применяется сама, строка не блокируется
    await prisma.googleSource.update({ where: { id: sourceId }, data: { writeBack: false } });
    put(nocurRow, COL.currency, null);
    await sync();
    expect((await get(admin, '/api/data-quality')).body.blocked.some((x: any) => x.contractNo === 'Л-NC от 05.03.2026')).toBe(false);
    expect((await contractBy('Л-NC от 05.03.2026')).currency).toBe('USD');
    await prisma.googleSource.update({ where: { id: sourceId }, data: { writeBack: true } });
  });

  it('подозрительное в таблице (долг ≠ сумма − оплачено) показывается, отмечается «разобрано» и возвращается', async () => {
    put(nocurRow, COL.currency, 'USD'); put(nocurRow, COL.debt, 123);
    await idle(); await sync();
    let dq = (await get(admin, '/api/data-quality')).body;
    const it0 = dq.issues.find((x: any) => x.code === 'DEBT_MISMATCH' && x.contractNo === 'Л-NC от 05.03.2026');
    expect(it0).toMatchObject({ ack: null, label: 'Долг в таблице не равен «Сумма − Оплачено»', contractId: (await contractBy('Л-NC от 05.03.2026')).id });
    const open = dq.counts.openIssues;
    expect((await post(viewer, '/api/data-quality/ack').send({ identityKey: it0.identityKey, code: it0.code })).status).toBe(403);
    expect((await post(admin, '/api/data-quality/ack').send({ identityKey: it0.identityKey, code: it0.code, note: 'долг в таблице считают иначе' })).status).toBe(201);
    dq = (await get(admin, '/api/data-quality')).body;
    expect(dq.counts.openIssues).toBe(open - 1);
    expect(dq.issues.find((x: any) => x.identityKey === it0.identityKey && x.code === 'DEBT_MISMATCH').ack.note).toBe('долг в таблице считают иначе');
    expect((await post(admin, '/api/data-quality/unack').send({ identityKey: it0.identityKey, code: it0.code })).status).toBe(201);
    expect((await get(admin, '/api/data-quality')).body.counts.openIssues).toBe(open);
    expect((await post(admin, '/api/data-quality/ack').send({ identityKey: 'x', code: 'НЕТ_ТАКОГО' })).status).toBe(400);
  });

  it('«Вернуть как было»: поле договора возвращается, в таблицу уходит прежнее значение; оплату так не вернуть; «В архив» для удалённой строки', async () => {
    await idle();
    const before = (await contractBy('Л-1 от 01.03.2026')).executor;
    put(6, COL.executor, 'Сидор');
    await sync();
    const ch = (await changes()).items.find((x: any) => x.field === 'Исполнитель' && x.toValue === 'Сидор');
    expect(ch).toBeTruthy();
    expect((await post(fin, `/api/sheet-sync/changes/${ch.id}/revert`)).status).toBe(403);
    const r = await post(admin, `/api/sheet-sync/changes/${ch.id}/revert`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await contractBy('Л-1 от 01.03.2026')).executor).toBe(before);
    expect((await post(admin, `/api/sheet-sync/changes/${ch.id}/revert`)).status).toBe(409);
    expect(await prisma.auditLog.count({ where: { action: 'sheet.revert' } })).toBeGreaterThanOrEqual(1);
    await idle(); await sync();
    expect(cell(6, COL.executor) ?? null).toBe(before);                                    // прежнее значение записано в таблицу
    await sync();
    expect((await contractBy('Л-1 от 01.03.2026')).executor).toBe(before);                 // и обратно не «возвращается»

    const paid = (await changes()).items.find((x: any) => x.kind === 'PAID');
    expect((await post(admin, `/api/sheet-sync/changes/${paid.id}/revert`)).status).toBe(400);

    const removed = (await changes()).items.find((x: any) => x.kind === 'ROW_REMOVED' && x.contractNo === 'Л-3 от 03.03.2026');
    expect((await post(admin, `/api/sheet-sync/changes/${ch.id}/archive`)).status).toBe(400);
    expect((await post(admin, `/api/sheet-sync/changes/${removed.id}/archive`)).status).toBe(201);
    expect((await contractBy('Л-3 от 03.03.2026')).status).toBe('ARCHIVED');
    expect((await changes()).items.find((x: any) => x.id === removed.id).resolution).toBe('договор отправлен в архив');
  });

  it('сигнал из таблицы (Apps Script): по ключу запускает синхронизацию через пару секунд; неверный ключ — 404; ключ можно отозвать', async () => {
    await idle();
    expect((await post(mgr, `/api/sheet-sync/sources/${sourceId}/hook`)).status).toBe(403);
    const h = await post(admin, `/api/sheet-sync/sources/${sourceId}/hook`);
    expect(h.status).toBe(201);
    expect(h.body.path).toBe(`/api/sheet-sync/hook/${h.body.token}`);
    const stored = (await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } })).hookTokenHash;
    expect(stored).toBeTruthy();
    expect(stored).not.toContain(h.body.token);                                              // хранится только хеш
    const http = request(app.getHttpServer());
    expect((await http.post('/api/sheet-sync/hook/' + 'x'.repeat(32))).status).toBe(404);
    put(6, COL.executor, 'По сигналу');
    const reads = readCount;
    expect((await http.post(h.body.path)).status).toBe(202);
    expect((await http.post(h.body.path)).status).toBe(202);                               // серия правок — одна синхронизация
    for (let i = 0; i < 40 && (await contractBy('Л-1 от 01.03.2026')).executor !== 'По сигналу'; i++) await wait(250);
    expect((await contractBy('Л-1 от 01.03.2026')).executor).toBe('По сигналу');
    expect(readCount - reads).toBe(1);
    expect((await del(admin, `/api/sheet-sync/sources/${sourceId}/hook`)).status).toBe(200);
    expect((await http.post(h.body.path)).status).toBe(404);
  });

  it('изменение денег в таблице сразу уходит в уведомления (если включены)', async () => {
    await idle();
    const { NotificationsService } = await import('../src/notifications/notifications.service');
    const svc = app.get(NotificationsService);
    const sent: string[] = [];
    const orig = svc.deliver.bind(svc);
    svc.deliver = (async (_s: unknown, _subj: string, text: string) => { sent.push(text); return { sent: 1, errors: [] }; }) as any;
    const prev = await prisma.appSetting.findUnique({ where: { key: 'notifications' } });
    await prisma.appSetting.upsert({ where: { key: 'notifications' }, create: { key: 'notifications', value: { enabled: true, telegramChatIds: ['123456'] } }, update: { value: { enabled: true, telegramChatIds: ['123456'] } } });
    try {
      put(nocurRow, COL.amount, 950); put(nocurRow, COL.debt, 950);
      await sync();
      expect(sent.join('\n')).toMatch(/Изменения в Google Sheets/);
      expect(sent.join('\n')).toMatch(/LV-NOCUR LLC · Л-NC от 05\.03\.2026: Сумма договора 900\.00 → 950\.00/);
      // выключено — не отправляется
      sent.length = 0;
      await prisma.appSetting.update({ where: { key: 'notifications' }, data: { value: { enabled: true, telegramChatIds: ['123456'], sheetAlerts: false } } });
      put(nocurRow, COL.amount, 960); put(nocurRow, COL.debt, 960);
      await sync();
      expect(sent).toHaveLength(0);
    } finally {
      svc.deliver = orig;
      if (prev) await prisma.appSetting.update({ where: { key: 'notifications' }, data: { value: prev.value as any } });
      else await prisma.appSetting.delete({ where: { key: 'notifications' } });
    }
  });

  it('источник по публичной ссылке переводится на подключённый аккаунт (для записи в таблицу)', async () => {
    await idle();
    await prisma.googleSource.update({ where: { id: sourceId }, data: { mode: 'PUBLIC', credentialId: null } });
    expect((await post(mgr, `/api/google/sources/${sourceId}/use-account`)).status).toBe(403);
    const r = await post(admin, `/api/google/sources/${sourceId}/use-account`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const src = await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } });
    expect(src.mode).toBe('OAUTH');
    expect(src.credentialId).toBeTruthy();
    expect((await admin.agent.get('/api/google/status')).body.connection).toMatchObject({ canWrite: true });
  });

  it('новый файл без изменений в строках не сохраняет копию реестра; ненужные скачанные файлы удаляются с диска', async () => {
    await idle();
    const { loadConfig } = await import('../src/config');
    const { mkdir, writeFile, utimes } = await import('node:fs/promises');
    const { existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const count = () => prisma.importBatch.count({ where: { sourceId } });
    await sync();
    const before = await count();
    const lastBatch = (await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } })).lastBatchId;
    // Google отдаёт файл с другими байтами (метаданные), а строки те же
    await prisma.googleSource.update({ where: { id: sourceId }, data: { lastSha: 'другой-файл' } });
    const r = await sync();
    expect(r.status).toBe('UNCHANGED');
    expect(await count()).toBe(before);
    expect((await prisma.googleSource.findUniqueOrThrow({ where: { id: sourceId } })).lastBatchId).toBe(lastBatch);
    // а правка, не меняющая деньги (колонка «Долг»), новую версию сохраняет — иначе «Качество данных» видело бы старое
    put(nocurRow, COL.debt, 1);
    expect((await sync()).batchId).not.toBe(lastBatch);

    const dir = join(loadConfig().UPLOAD_DIR, 'gsheets');
    await mkdir(dir, { recursive: true });
    const orphan = join(dir, 'orphan-test.xlsx'), fresh = join(dir, 'fresh-test.xlsx');
    await writeFile(orphan, 'x'); await writeFile(fresh, 'x');
    const old = new Date(Date.now() - 3600_000); await utimes(orphan, old, old);
    const used = (await prisma.importBatch.findFirstOrThrow({ where: { sourceId }, orderBy: { createdAt: 'desc' } })).filePath;
    await utimes(used, old, old);
    expect(await app.get(GoogleSyncService).sweepFiles(true)).toBeGreaterThanOrEqual(1);
    expect(existsSync(orphan)).toBe(false);    // ни одна версия на него не ссылается
    expect(existsSync(fresh)).toBe(true);      // свежий — может ещё записываться
    expect(existsSync(used)).toBe(true);       // нужен версии реестра
  });
});
