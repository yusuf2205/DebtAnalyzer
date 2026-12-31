import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.factory';

let app: NestExpressApplication, prisma: PrismaClient;
const PW = 'StrongPassw0rd!x';
type S = { agent: ReturnType<typeof request.agent>; csrf: string; id?: string };
async function login(email: string, password: string): Promise<S & { status: number }> {
  const agent = request.agent(app.getHttpServer());
  const r = await agent.post('/api/auth/login').send({ email, password });
  return { agent, csrf: r.body?.user?.csrfToken, status: r.status, id: r.body?.user?.id };
}
const post = (s: S, u: string) => s.agent.post(u).set('x-csrf-token', s.csrf);
const put = (s: S, u: string) => s.agent.put(u).set('x-csrf-token', s.csrf);
const del = (s: S, u: string) => s.agent.delete(u).set('x-csrf-token', s.csrf);
const get = (s: S, u: string) => s.agent.get(u);
async function user(admin: S, email: string, role: string) {
  await post(admin, '/api/users').send({ email, name: email.split('@')[0], role, password: PW });
  const a = await login(email, PW); await post(a, '/api/auth/change-password').send({ current: PW, next: PW + '2' });
  return login(email, PW + '2');
}
const uniq = () => randomUUID().slice(0, 8);
let admin: S, mgr: S, fin: S, viewer: S;
const saved: Record<string, string | undefined> = {};
const setEnv = (o: Record<string, string>) => { for (const [k, v] of Object.entries(o)) { if (!(k in saved)) saved[k] = process.env[k]; process.env[k] = v; } };

beforeAll(async () => {
  app = await createApp({ logger: false }); await app.init(); prisma = new PrismaClient();
  const r = await login('root@example.test', 'InitialPassw0rd!');
  if (r.status === 200) await post(r, '/api/auth/change-password').send({ current: 'InitialPassw0rd!', next: PW });
  admin = await login('root@example.test', PW);
  mgr = await user(admin, `fo-mgr-${uniq()}@example.test`, 'MANAGER');
  fin = await user(admin, `fo-fin-${uniq()}@example.test`, 'FINANCE');
  viewer = await user(admin, `fo-view-${uniq()}@example.test`, 'VIEWER');
});
afterAll(async () => {
  await prisma.appSetting.deleteMany({ where: { key: { in: ['periodLock', 'driveBackup', 'heartbeat'] } } });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await prisma.$disconnect(); await app.close();
});

const iso = (d: Date) => d.toISOString().slice(0, 10);
const today = iso(new Date());
const firstOfPrevMonth = (() => { const d = new Date(); return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1))); })();
const lastOfPrevMonth = (() => { const d = new Date(); return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0))); })();
async function newContract(o: { supplier?: string; number?: string; amount?: string; currency?: string; taxId?: string } = {}) {
  const sup = await post(mgr, '/api/suppliers').send({ name: o.supplier ?? `FO-SUP-${uniq()}`, ...(o.taxId ? { taxId: o.taxId } : {}) });
  expect(sup.status, JSON.stringify(sup.body)).toBe(201);
  const c = await post(mgr, '/api/contracts').send({ supplierId: sup.body.id, number: o.number ?? `FO-${uniq()}`, amount: o.amount ?? '100000', currency: o.currency ?? 'UZS', openingPaid: '0' });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  return { id: c.body.id as string, supplierId: sup.body.id as string };
}
const pay = (s: S, contractId: string, o: object = {}) => post(s, '/api/payments').send({ contractId, paymentDate: today, amount: '100', idempotencyKey: randomUUID(), ...o });

describe('закрытие месяца', () => {
  it('незавершённые платежи мешают закрыть; в закрытом периоде платежи не создаются, не меняются и не подтверждаются; сторно — сегодняшней датой', async () => {
    const c = await newContract();
    const draft = await pay(mgr, c.id, { paymentDate: firstOfPrevMonth, amount: '10' });
    expect(draft.status).toBe(201);
    const month = firstOfPrevMonth.slice(0, 7);
    expect((await post(mgr, '/api/period/close').send({ month })).status).toBe(403);           // закрывает финансист
    const blocked = await post(fin, '/api/period/close').send({ month });
    expect(blocked.status).toBe(400);
    expect(blocked.body.code).toBe('PERIOD_UNFINISHED');
    expect((await post(fin, '/api/period/close').send({ month: today.slice(0, 7) })).status).toBe(400);   // текущий месяц закрыть нельзя

    // подтверждённый платёж прошлого месяца — до закрытия
    const p = await pay(mgr, c.id, { paymentDate: firstOfPrevMonth, amount: '20', submit: true });
    expect((await post(fin, `/api/payments/${p.body.id}/approve`).send({})).status).toBe(201);
    // закрываем (незавершённые платежи других тестов не мешают проверке самих правил — фиксируем напрямую)
    await prisma.appSetting.upsert({ where: { key: 'periodLock' }, create: { key: 'periodLock', value: { closedThrough: lastOfPrevMonth, history: [] } }, update: { value: { closedThrough: lastOfPrevMonth, history: [] } } });
    expect((await get(viewer, '/api/period')).body.closedThrough).toBe(lastOfPrevMonth);

    const late = await pay(mgr, c.id, { paymentDate: firstOfPrevMonth, amount: '30' });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('PERIOD_CLOSED');
    expect((await s_patch(mgr, `/api/payments/${draft.body.id}`).send({ amount: '11' })).status).toBe(409);
    expect((await post(mgr, `/api/payments/${draft.body.id}/submit`)).status).toBe(409);
    expect((await post(mgr, `/api/payments/${draft.body.id}/cancel`).send({})).status).toBe(409);
    expect((await pay(mgr, c.id, { amount: '40' })).status).toBe(201);                                  // сегодняшняя дата — открыт
    const rev = await post(fin, `/api/payments/${p.body.id}/reverse`).send({ reason: 'ошибка суммы' });
    expect(rev.status, JSON.stringify(rev.body)).toBe(201);
    expect(rev.body.paymentDate).toBe(today);

    // открыть обратно — только с причиной; в истории остаётся
    expect((await post(fin, '/api/period/reopen').send({ month })).status).toBe(400);
    const re = await post(fin, '/api/period/reopen').send({ month, reason: 'нашли ошибку в выписке' });
    expect(re.status).toBe(201);
    expect((await get(fin, '/api/period')).body.history[0]).toMatchObject({ action: 'reopen', reason: 'нашли ошибку в выписке' });
    expect((await s_patch(mgr, `/api/payments/${draft.body.id}`).send({ amount: '12' })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: 'period.reopen' } })).toBeGreaterThanOrEqual(1);

    // закрытие через API (месяц без платежей) и запись в журнал
    await prisma.appSetting.delete({ where: { key: 'periodLock' } });
    const ok = await post(fin, '/api/period/close').send({ month: '2001-01' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.closedThrough).toBe('2001-01-31');
    await prisma.appSetting.delete({ where: { key: 'periodLock' } });
  });
});
const s_patch = (s: S, u: string) => s.agent.patch(u).set('x-csrf-token', s.csrf);

describe('заявки на оплату и платёжный календарь', () => {
  it('менеджер просит, финансист согласует, оплата закрывает заявку; календарь по дням с итогом в UZS', async () => {
    const c = await newContract({ currency: 'UZS' });
    const due = iso(new Date(Date.now() + 2 * 86400_000));
    expect((await post(mgr, '/api/payment-requests').send({ contractId: c.id, amount: '5000', dueDate: '2001-01-01' })).status).toBe(400);
    expect((await post(viewer, '/api/payment-requests').send({ contractId: c.id, amount: '5000', dueDate: due })).status).toBe(403);
    const r = await post(mgr, '/api/payment-requests').send({ contractId: c.id, amount: '5000', dueDate: due, comment: 'аванс' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ status: 'REQUESTED', currency: 'UZS', amount: '5000.00', dueDate: due });
    expect((await post(mgr, `/api/payment-requests/${r.body.id}/approve`)).status).toBe(403);

    let cal = (await get(viewer, '/api/payment-requests/calendar?days=7')).body;
    const day = cal.days.find((d: any) => d.date === due);
    expect(day.items.map((x: any) => x.id)).toContain(r.body.id);
    expect(cal.awaiting).toBeGreaterThanOrEqual(1);
    // в заявке — состояние договора: сумма, оплачено, долг (что останется после оплаты считает экран)
    const item = day.items.find((x: any) => x.id === r.body.id);
    expect(Number(item.contract.amount)).toBe(Number(item.contract.paid) + Number(item.contract.debt));
    expect(item.contract.amount).toMatch(/^\d+\.\d{2}$/);

    expect((await post(fin, `/api/payment-requests/${r.body.id}/paid`).send({ note: 'оплачено' })).status).toBe(400);  // ещё не согласована
    expect((await post(fin, `/api/payment-requests/${r.body.id}/approve`)).status).toBe(201);
    cal = (await get(viewer, '/api/payment-requests/calendar?days=7')).body;
    expect(cal.days.find((d: any) => d.date === due).approved.byCurrency).toEqual(expect.arrayContaining([expect.objectContaining({ currency: 'UZS' })]));
    expect(cal.days.find((d: any) => d.date === due).approved.totalUzs).not.toBe('0.00');

    // оплата: платёж другого договора не подходит; свой — подходит
    const other = await newContract();
    const foreign = await pay(mgr, other.id, { amount: '5000', submit: true });
    expect((await post(mgr, `/api/payment-requests/${r.body.id}/paid`).send({ paymentId: foreign.body.id })).status).toBe(400);
    const own = await pay(mgr, c.id, { amount: '5000', submit: true });
    const paid = await post(mgr, `/api/payment-requests/${r.body.id}/paid`).send({ paymentId: own.body.id });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body).toMatchObject({ status: 'PAID', paymentId: own.body.id });
    expect((await get(viewer, '/api/payment-requests/calendar?days=7')).body.days.find((d: any) => d.date === due).items.map((x: any) => x.id)).not.toContain(r.body.id);
    // на долг заявка не влияет
    expect((await get(viewer, `/api/contracts/${c.id}`)).body.debt).toBe('100000.00');

    // отклонение с причиной, отмена
    const r2 = await post(mgr, '/api/payment-requests').send({ contractId: c.id, amount: '1', dueDate: due });
    expect((await post(fin, `/api/payment-requests/${r2.body.id}/reject`).send({})).status).toBe(400);
    expect((await post(fin, `/api/payment-requests/${r2.body.id}/reject`).send({ reason: 'нет денег' })).body).toMatchObject({ status: 'REJECTED', rejectReason: 'нет денег' });
    expect((await post(mgr, `/api/payment-requests/${r2.body.id}/cancel`)).body.status).toBe('CANCELLED');

    // «Оплачено» без выбранного платежа — платёж создаётся сам; подтверждается сразу, если это можно
    const mk = async (amount: string) => { const x = (await post(mgr, '/api/payment-requests').send({ contractId: c.id, amount, dueDate: due })).body; expect((await post(fin, `/api/payment-requests/${x.id}/approve`)).status).toBe(201); return x.id as string; };
    const r3 = await mk('20000');
    const p3 = await post(admin, `/api/payment-requests/${r3}/paid`).send({ note: 'п/п 15' });
    expect(p3.status, JSON.stringify(p3.body)).toBe(201);
    expect(p3.body.status).toBe('PAID');
    const pay3 = await prisma.payment.findUniqueOrThrow({ where: { id: p3.body.paymentId } });
    expect(pay3).toMatchObject({ status: 'APPROVED', kind: 'PAYMENT', currency: 'UZS' });
    expect(pay3.amount.toFixed(2)).toBe('20000.00');
    expect((await get(viewer, `/api/contracts/${c.id}`)).body.debt).toBe('80000.00');   // сразу в «Оплачено»
    // согласовал и отметил один и тот же финансист — платёж ждёт второго подтверждения
    const r4 = await mk('1000');
    const p4 = await post(fin, `/api/payment-requests/${r4}/paid`).send({ note: 'оплачено' });
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: p4.body.paymentId } })).status).toBe('PENDING');
    // у менеджера нет права подтверждать
    const r5 = await mk('1000');
    const p5 = await post(mgr, `/api/payment-requests/${r5}/paid`).send({ note: 'оплачено' });
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: p5.body.paymentId } })).status).toBe('PENDING');
    expect((await get(viewer, `/api/contracts/${c.id}`)).body.debt).toBe('80000.00');
    // переплата — тоже ждёт подтверждения
    const r6 = await mk('90000');
    const p6 = await post(admin, `/api/payment-requests/${r6}/paid`).send({ note: 'оплачено' });
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: p6.body.paymentId } })).status).toBe('PENDING');
  });

  it('оплата по заявке видна сама: платежи приложения и рост «Оплачено» в таблице гасят заявки по очереди — частично, затем полностью', async () => {
    const c = await newContract({ amount: '10000', currency: 'UZS' });
    const due = iso(new Date(Date.now() + 3 * 86400_000));
    const r1 = (await post(mgr, '/api/payment-requests').send({ contractId: c.id, amount: '3000', dueDate: due })).body;
    const r2 = (await post(mgr, '/api/payment-requests').send({ contractId: c.id, amount: '2000', dueDate: due })).body;
    const view = async () => new Map((await get(fin, `/api/payment-requests?contractId=${c.id}`)).body.items.map((x: any) => [x.id, [x.payState, x.paidAmount]]));
    expect((await view()).get(r1.id)).toEqual(['NONE', '0.00']);
    // бухгалтер отметил в таблице 1 000 — первая заявка оплачена частично
    await prisma.sheetChange.create({ data: { sourceId: 'test', contractId: c.id, kind: 'PAID', field: 'Оплачено', fromValue: '0.00', toValue: '1000.00', at: new Date() } });
    let v = await view();
    expect(v.get(r1.id)).toEqual(['PARTIAL', '1000.00']);
    expect(v.get(r2.id)).toEqual(['NONE', '0.00']);
    // платёж приложения 2 500: первая закрыта, остаток 500 — на вторую
    const p = await pay(mgr, c.id, { amount: '2500', submit: true });
    expect((await post(fin, `/api/payments/${p.body.id}/approve`).send({})).status).toBe(201);
    v = await view();
    expect(v.get(r1.id)).toEqual(['PAID', '3000.00']);
    expect(v.get(r2.id)).toEqual(['PARTIAL', '500.00']);
    // то же — в служебных записках не ломается (поле pay есть у записок без заявок — null)
    expect((await get(fin, `/api/memos?contractId=${c.id}`)).status).toBe(200);
  });
});

/** Выписка банк-клиента: шапка над таблицей, колонки как в выгрузке, дебет/кредит раздельно. */
async function statementXlsx(rows: { date: string; doc: string; who: string; inn?: string; purpose: string; debit?: number; credit?: number }[]) {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Выписка');
  ws.addRow(['Выписка по счёту 20208000900123456001']);
  ws.addRow(['Период: ' + rows[0]!.date]);
  ws.addRow([]);
  ws.addRow(['Дата', '№ док.', 'Наименование получателя', 'ИНН', 'Назначение платежа', 'Дебет', 'Кредит']);
  for (const r of rows) ws.addRow([r.date.split('-').reverse().join('.'), r.doc, r.who, r.inn ?? '', r.purpose, r.debit ?? '', r.credit ?? '']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const upload = (s: S, buf: Buffer, name = `vyp-${uniq()}.xlsx`, currency = 'UZS') => post(s, '/api/bank/statements').field('currency', currency).attach('file', buf, { filename: name, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

describe('сверка с банковской выпиской', () => {
  it('списания находятся в учёте (платёж приложения), без учёта — можно создать платёж или отметить «не про договоры»; поступления пропускаются; повтор операции не считается дважды', async () => {
    const inn = String(300000000 + Math.floor(Math.random() * 99999999)).slice(0, 9);
    const a = await newContract({ supplier: `BANK-ALFA ${uniq()} MCHJ`, number: `Д-${uniq().slice(0, 4)} от 01.02.2026`, taxId: inn, amount: '9000000' });
    const bName = `BANK-BETA ${uniq()} LLC`;
    const b = await newContract({ supplier: bName, number: `77/${uniq().slice(0, 3)}`, amount: '9000000' });
    const bNo = (await prisma.contract.findUniqueOrThrow({ where: { id: b.id } })).number!;
    const p = await pay(mgr, a.id, { amount: '1500000', submit: true, paymentDate: today });
    expect((await post(fin, `/api/payments/${p.body.id}/approve`).send({})).status).toBe(201);

    const buf = await statementXlsx([
      { date: today, doc: '101', who: 'ООО «Альфа» какое-то другое написание', inn, purpose: 'Оплата по договору', debit: 1500000 },
      { date: today, doc: '102', who: bName, purpose: `Предоплата по договору № ${bNo} за кабель`, debit: 250000.5 },
      { date: today, doc: '103', who: 'Налоговая инспекция', purpose: 'НДС', debit: 999 },
      { date: today, doc: '104', who: 'Покупатель', purpose: 'Поступление', credit: 50000 },
    ]);
    expect((await upload(mgr, buf)).status).toBe(403);
    const up = await upload(fin, buf, 'vyp-1.xlsx');
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    expect(up.body).toMatchObject({ lines: 3, skippedIncoming: 1, duplicates: 0 });
    expect((await upload(fin, buf, 'vyp-1-copy.xlsx')).status).toBe(409);          // тот же файл

    const st = (await get(viewer, `/api/bank/statements/${up.body.id}`)).body;
    const byDoc = (d: string) => st.lines.find((l: any) => l.docNo === d);
    expect(byDoc('101')).toMatchObject({ status: 'MATCHED', matchKind: 'payment', paymentId: p.body.id, contract: { id: a.id } });   // по ИНН
    expect(byDoc('102')).toMatchObject({ status: 'UNMATCHED', amount: '250000.50', contract: { id: b.id } });                        // по номеру договора в назначении
    expect(byDoc('103')).toMatchObject({ status: 'UNMATCHED', contract: null });
    expect(st.statement).toMatchObject({ accountNo: '20208000900123456001', currency: 'UZS' });

    // по строке без учёта — создать платёж (на подтверждение) → строка «создан платёж»
    expect((await post(viewer, `/api/bank/lines/${byDoc('102').id}/payment`)).status).toBe(403);
    const cp = await post(fin, `/api/bank/lines/${byDoc('102').id}/payment`);
    expect(cp.status, JSON.stringify(cp.body)).toBe(201);
    const np = await prisma.payment.findUniqueOrThrow({ where: { id: cp.body.paymentId } });
    expect(np).toMatchObject({ status: 'PENDING', contractId: b.id, bankDocument: 'п/п № 102' });
    expect(np.amount.toFixed(2)).toBe('250000.50');
    expect((await post(fin, `/api/bank/lines/${byDoc('102').id}/payment`)).status).toBe(400);   // повторно нельзя

    // налог — не относится к договорам; «учтено» без договора нельзя
    expect((await post(fin, `/api/bank/lines/${byDoc('103').id}/accept`).send({})).status).toBe(400);
    expect((await post(fin, `/api/bank/lines/${byDoc('103').id}/ignore`).send({ note: 'налог' })).body).toMatchObject({ status: 'IGNORED', note: 'налог' });

    // вторая выписка с той же операцией — строка помечается как повтор и не сверяется второй раз
    const buf2 = await statementXlsx([{ date: today, doc: '101', who: 'ООО «Альфа» какое-то другое написание', inn, purpose: 'Оплата по договору', debit: 1500000 }, { date: today, doc: '105', who: 'Банк', purpose: 'Комиссия', debit: 1 }]);
    const up2 = await upload(fin, buf2, 'vyp-2.xlsx');
    expect(up2.body).toMatchObject({ lines: 2, duplicates: 1 });
    const st2 = (await get(viewer, `/api/bank/statements/${up2.body.id}`)).body;
    expect(st2.lines.find((l: any) => l.docNo === '101').status).toBe('DUPLICATE');

    // обратная сторона: подтверждённый платёж за период, которого нет в выписке
    const c3 = await newContract();
    const p3 = await pay(mgr, c3.id, { amount: '777', submit: true });
    await post(fin, `/api/payments/${p3.body.id}/approve`).send({});
    const again = (await get(viewer, `/api/bank/statements/${up.body.id}`)).body;
    expect(again.missing.payments.map((x: any) => x.id)).toContain(p3.body.id);
    expect(again.missing.payments.map((x: any) => x.id)).not.toContain(p.body.id);

    expect((await get(viewer, '/api/bank/statements')).body.items.length).toBeGreaterThanOrEqual(2);
    expect((await del(fin, `/api/bank/statements/${up2.body.id}`)).status).toBe(200);
    expect(await prisma.payment.count({ where: { id: cp.body.paymentId } })).toBe(1);     // платёж, созданный по строке, остаётся
  });

  it('оплата, внесённая только в таблицу (прирост «Оплачено»), тоже считается учтённой', async () => {
    const name = `BANK-SHEET ${uniq()} MCHJ`;
    const c = await newContract({ supplier: name, number: `S-${uniq().slice(0, 4)}`, amount: '9000000' });
    await prisma.sheetChange.create({ data: { sourceId: 'test', contractId: c.id, supplierName: name, kind: 'PAID', field: 'Оплачено', fromValue: '100000.00', toValue: '420000.00', at: new Date() } });
    const up = await upload(fin, await statementXlsx([{ date: today, doc: '201', who: name, purpose: 'оплата', debit: 320000 }]));
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const l = (await get(viewer, `/api/bank/statements/${up.body.id}`)).body.lines[0];
    expect(l).toMatchObject({ status: 'MATCHED', matchKind: 'sheet', contract: { id: c.id } });
    expect(l.sheetChangeId).toBeTruthy();
  });

  it('файл без таблицы операций — понятная ошибка', async () => {
    const wb = new ExcelJS.Workbook(); wb.addWorksheet('Лист1').addRow(['что-то']);
    const r = await upload(fin, Buffer.from(await wb.xlsx.writeBuffer()));
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/Дата/);
  });
});

// ---------- имитация Google Drive и внешнего сторожа ----------
let server: Server, base = '';
const drive = { files: new Map<string, { name: string; size: number; parents: string[] }>(), sessions: new Map<string, { name: string; parents: string[] }>(), deleted: [] as string[], seq: 0 };
const pings: { path: string; body: string }[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const json = (code: number, o: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/token') return json(200, { access_token: 'AT' });
      if (u.pathname.startsWith('/ping')) { pings.push({ path: u.pathname, body: body.toString() }); return json(200, {}); }
      if (req.headers.authorization !== 'Bearer AT' && !u.pathname.startsWith('/session/')) return json(401, {});
      if (u.pathname === '/drive/v3/files' && req.method === 'POST') { const id = `FOLDER${++drive.seq}`; return json(200, { id }); }
      if (u.pathname === '/upload/drive/v3/files' && req.method === 'POST') { const m = JSON.parse(body.toString()); const sid = `S${++drive.seq}`; drive.sessions.set(sid, m); res.writeHead(200, { location: `${base}/session/${sid}` }); return void res.end(); }
      if (u.pathname.startsWith('/session/') && req.method === 'PUT') { const m = drive.sessions.get(u.pathname.split('/')[2]!)!; const id = `F${++drive.seq}`; drive.files.set(id, { name: m.name, size: body.length, parents: m.parents }); return json(200, { id }); }
      const f = /^\/drive\/v3\/files\/([\w-]+)$/.exec(u.pathname);
      if (f && req.method === 'GET') { const x = drive.files.get(f[1]!); return f[1]!.startsWith('FOLDER') ? json(200, { id: f[1], trashed: false }) : x ? json(200, { id: f[1], size: String(x.size) }) : json(404, {}); }
      if (f && req.method === 'DELETE') { drive.deleted.push(f[1]!); drive.files.delete(f[1]!); res.writeHead(204); return void res.end(); }
      json(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await prisma.googleCredential.deleteMany({ where: { email: 'drive-owner@gmail.test' } }); await new Promise((r) => server.close(r)); });

describe('копия в Google Drive, внешний сторож, обновление', () => {
  it('без подключения с доступом к Drive включить нельзя; с ним — свежая копия и архив документов уходят в папку, повторно не отправляются', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-bk-'));
    writeFileSync(join(dir, 'pf-20261101-010000.dump'), 'old'); writeFileSync(join(dir, 'pf-20261130-010000.dump'), 'newest-dump-bytes');
    writeFileSync(join(dir, 'pf-20261130-010000.dump.sha256'), 'abc  pf-20261130-010000.dump'); writeFileSync(join(dir, 'uploads-20261130-010000.tgz'), 'tgz-bytes');
    setEnv({ BACKUP_DIR: dir, GOOGLE_DRIVE_BASE: base, GOOGLE_TOKEN_URL: `${base}/token`, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs', GOOGLE_REDIRECT_URI: 'http://localhost/cb', TOKEN_ENCRYPTION_KEY: 'unit-test-encryption-key-0123456789abcdef' });
    await prisma.googleCredential.deleteMany({ where: { email: 'drive-owner@gmail.test' } });
    expect((await put(admin, '/api/system/drive').send({ enabled: true, keepDays: 60 })).status).toBe(400);
    expect((await get(admin, '/api/system/ops')).body.drive).toMatchObject({ available: false, enabled: false });

    const { encryptSecret } = await import('../src/google/google-client.service');
    await prisma.googleCredential.create({ data: { userId: fin.id!, email: 'drive-owner@gmail.test', refreshTokenEnc: encryptSecret('RT'), scope: 'openid email https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file', canWrite: true } });
    expect((await put(viewer, '/api/system/drive').send({ enabled: true })).status).toBe(403);
    expect((await put(admin, '/api/system/drive').send({ enabled: true, keepDays: 60 })).status).toBe(200);
    const r = await post(admin, '/api/system/drive/run');
    expect(r.status).toBe(201);
    expect(r.body.ok, r.body.detail).toBe(true);
    expect([...drive.files.values()].map((f) => f.name).sort()).toEqual(['pf-20261130-010000.dump', 'pf-20261130-010000.dump.sha256', 'uploads-20261130-010000.tgz']);
    expect([...drive.files.values()].find((f) => f.name.endsWith('.dump'))!.size).toBe('newest-dump-bytes'.length);
    const ops = (await get(admin, '/api/system/ops')).body;
    expect(ops.drive).toMatchObject({ enabled: true, lastOk: true, files: 3, googleEmail: 'drive-owner@gmail.test' });
    expect(ops.drive.uploaded).toBeUndefined();
    const sys = (await get(admin, '/api/system/status')).body;
    expect(sys.checks.find((c: any) => c.id === 'offsite')).toMatchObject({ status: 'ok', title: 'Копия вне NAS (Google Drive)' });

    // ничего нового — ничего не отправляется
    const n = drive.files.size;
    await post(admin, '/api/system/drive/run');
    expect(drive.files.size).toBe(n);
    // новая копия — отправляется только она
    writeFileSync(join(dir, 'pf-20261201-010000.dump'), 'next');
    await post(admin, '/api/system/drive/run');
    expect([...drive.files.values()].some((f) => f.name === 'pf-20261201-010000.dump')).toBe(true);
    expect(drive.files.size).toBe(n + 1);
  });

  it('внешний сторож: адрес только https (в тестах — локальный), пинг уходит сразу; при проблемах — /fail со списком', async () => {
    expect((await put(admin, '/api/system/heartbeat').send({ url: 'http://example.com/x' })).status).toBe(400);
    expect((await put(viewer, '/api/system/heartbeat').send({ url: `${base}/ping/abc` })).status).toBe(403);
    const r = await put(admin, '/api/system/heartbeat').send({ url: `${base}/ping/abc` });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(pings.length).toBeGreaterThanOrEqual(1);
    const { OpsService } = await import('../src/system/ops.service');
    await app.get(OpsService).ping({ status: 'error', checks: [{ status: 'error', title: 'Резервные копии', detail: 'копий нет' }] });
    expect(pings.at(-1)).toMatchObject({ path: '/ping/abc/fail', body: 'Резервные копии: копий нет' });
    expect((await get(admin, '/api/system/ops')).body.heartbeat).toMatchObject({ lastOk: true });
    expect((await put(admin, '/api/system/heartbeat').send({ url: null })).status).toBe(200);
  });

  it('кнопка «Обновить» только оставляет заявку для NAS; состояние читается из файла NAS', async () => {
    expect((await post(admin, '/api/system/update')).status).toBe(400);   // не настроено
    const dir = mkdtempSync(join(tmpdir(), 'pf-ops-'));
    setEnv({ OPS_DIR: dir });
    writeFileSync(join(dir, 'update-state.json'), JSON.stringify({ at: '2026-12-01T00:00:00Z', status: 'idle', current: 'a'.repeat(40), available: 'b'.repeat(40), detail: 'есть новая версия', mode: 'button' }));
    expect((await post(viewer, '/api/system/update')).status).toBe(403);
    expect((await post(admin, '/api/system/update')).status).toBe(201);
    expect(existsSync(join(dir, 'update-request.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'update-request.json'), 'utf8')).byEmail).toBe('root@example.test');
    const u = (await get(admin, '/api/system/ops')).body.update;
    expect(u).toMatchObject({ configured: true, state: { status: 'idle', detail: 'есть новая версия' }, request: { byEmail: 'root@example.test' } });
  });
});

describe('утренняя сводка', () => {
  it('оплачено вчера, заявки на неделю, качество данных; старые настройки уведомлений остаются действительными', async () => {
    const c = await newContract({ currency: 'USD' });
    const y = iso(new Date(Date.now() - 86400_000));
    const p = await pay(mgr, c.id, { amount: '321', submit: true, paymentDate: y });
    expect((await post(fin, `/api/payments/${p.body.id}/approve`).send({})).status).toBe(201);
    const r = await post(mgr, '/api/payment-requests').send({ contractId: c.id, amount: '50', dueDate: today });
    await post(fin, `/api/payment-requests/${r.body.id}/approve`);
    const { DigestService } = await import('../src/notifications/digest.service');
    const ds = app.get(DigestService);
    const d = await ds.build(3);
    expect(d.paid.byCurrency.find((x) => x.currency === 'USD')).toBeTruthy();
    expect(d.requests.week.count).toBeGreaterThanOrEqual(1);
    const { text } = ds.render(d);
    expect(text).toMatch(/Оплачено вчера: .*USD/);
    expect(text).toMatch(/К оплате по заявкам на 7 дней/);

    // настройки, сохранённые до появления новых пунктов, не «ломаются» (и не выключают уведомления)
    const prev = await prisma.appSetting.findUnique({ where: { key: 'notifications' } });
    await prisma.appSetting.upsert({ where: { key: 'notifications' }, create: { key: 'notifications', value: { enabled: true, hour: 8, weekdaysOnly: false, leadDays: 3, telegramChatIds: ['123456'], emails: [], include: { overdue: true, upcoming: true, pending: true, plant: true, fx: true, system: true }, alerts: true } }, update: { value: { enabled: true, hour: 8, weekdaysOnly: false, leadDays: 3, telegramChatIds: ['123456'], emails: [], include: { overdue: true, upcoming: true, pending: true, plant: true, fx: true, system: true }, alerts: true } } });
    const { NotificationsService } = await import('../src/notifications/notifications.service');
    const s = await app.get(NotificationsService).settings();
    expect(s).toMatchObject({ enabled: true, telegramChatIds: ['123456'], include: { paid: true, requests: true, quality: true } });
    if (prev) await prisma.appSetting.update({ where: { key: 'notifications' }, data: { value: prev.value as any } });
    else await prisma.appSetting.delete({ where: { key: 'notifications' } });
  });
});
