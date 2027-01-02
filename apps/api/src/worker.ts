import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import PgBoss from 'pg-boss';
import { AppModule } from './app.module';
import { AuthService } from './auth/auth.service';
import { AnalyticsService } from './analytics/analytics.service';
import { PrismaService } from './prisma/prisma.service';
import { GoogleSyncService } from './google/google-sync.service';
import { CbuService } from './fx/cbu.service';
import { NotificationsService } from './notifications/notifications.service';
import { DriveBackupService } from './system/drive-backup.service';
import { DriveDocsService } from './system/drive-docs.service';
import { OpsService } from './system/ops.service';
import { SystemController } from './system/system.controller';
import { DocBotService } from './memos/doc-bot.service';
import { MorningService } from './notifications/morning.service';

/**
 * Worker: фоновые задачи на PostgreSQL (pg-boss) — без Redis.
 *  - cleanup-sessions: раз в час удаляет просроченные сессии;
 *  - debt-snapshot: раз в сутки фиксирует задолженность по валютам (график динамики на дашборде);
 *  - google-sync-due: каждые 5 минут запускает синхронизацию источников Google Sheets, которым подошло время
 *    (интервал задаётся в источнике, по умолчанию 60 минут). Синхронизация только читает таблицу и готовит
 *    предпросмотр изменений — договоры и платежи сама не меняет.
 */
async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL не задан');
  const ctx = await NestFactory.createApplicationContext(AppModule, { logger: ['warn', 'error', 'log'] });
  const auth = ctx.get(AuthService), google = ctx.get(GoogleSyncService), analytics = ctx.get(AnalyticsService), notifications = ctx.get(NotificationsService), cbu = ctx.get(CbuService);

  const boss = new PgBoss(url);
  boss.on('error', (e) => console.error('[worker] pg-boss error', e));
  await boss.start();

  await boss.createQueue('cleanup-sessions');
  await boss.schedule('cleanup-sessions', '17 * * * *');
  await boss.work('cleanup-sessions', async () => { console.log(`[worker] cleanup-sessions: удалено ${await auth.purgeExpired()}`); });

  await boss.createQueue('google-sync-due');
  await boss.schedule('google-sync-due', '* * * * *'); // каждую минуту: источники с живой синхронизацией опрашиваются раз в минуту
  await boss.work('google-sync-due', async () => {
    const r = await google.runDue();
    if (r.ran || r.failed) console.log(`[worker] google-sync-due: выполнено ${r.ran}, с ошибкой ${r.failed}`);
  });

  // Ежедневный снимок портфеля для графика динамики задолженности (идемпотентен; дашборд тоже создаёт его при открытии).
  await boss.createQueue('debt-snapshot');
  await boss.schedule('debt-snapshot', '10 0 * * *');
  await boss.work('debt-snapshot', async () => { const r = await analytics.captureSnapshot(); console.log(`[worker] debt-snapshot: создано ${r.created}`); });

  // Курсы ЦБ: раз в сутки подтягиваем свежие курсы как «ожидают подтверждения» (применяет их только человек).
  await boss.createQueue('fx-cbu');
  await boss.schedule('fx-cbu', '40 0 * * *');
  await boss.work('fx-cbu', async () => {
    try { const r = await cbu.sync(); console.log(`[worker] fx-cbu: создано ${r.created.length}, пропущено ${r.skipped.length}`); }
    catch (e) { console.error('[worker] fx-cbu', (e as Error).message); }
  });

  // Уведомления: каждые 10 минут проверяем, не пора ли отправить ежедневную сводку и нет ли проблем системы.
  await boss.createQueue('notify-tick');
  await boss.schedule('notify-tick', '*/10 * * * *');
  await boss.work('notify-tick', async () => {
    try { const r = await notifications.tick(); if (r.digest || r.alert) console.log(`[worker] notify-tick: сводка ${r.digest ? 'отправлена' : '—'}, тревога ${r.alert ? 'отправлена' : '—'}`); }
    catch (e) { console.error('[worker] notify-tick', (e as Error).message); }
  });

  // Копия вне NAS в Google Drive: раз в час проверяем, появилась ли новая копия на NAS, и отправляем её (если включено).
  const drive = ctx.get(DriveBackupService);
  await boss.createQueue('drive-backup');
  await boss.schedule('drive-backup', '25 * * * *');
  await boss.work('drive-backup', async () => {
    try { const r = await drive.run(); if (r.detail !== 'выключено' && r.detail !== 'нечего отправлять') console.log(`[worker] drive-backup: ${r.detail}`); }
    catch (e) { console.error('[worker] drive-backup', (e as Error).message); }
  });

  // Документы договоров — копией в Google Drive: каждые 5 минут то, что ещё не отправлено (сразу после прикрепления отправка идёт сама).
  const driveDocs = ctx.get(DriveDocsService);
  await boss.createQueue('drive-docs');
  await boss.schedule('drive-docs', '*/5 * * * *');
  await boss.work('drive-docs', async () => {
    try { const r = await driveDocs.sweep(); if (r.ok || r.fail) console.log(`[worker] drive-docs: отправлено ${r.ok}, с ошибкой ${r.fail}`); }
    catch (e) { console.error('[worker] drive-docs', (e as Error).message); }
  });

  // Внешний сторож: каждые 5 минут «я жив» (или «/fail» с проблемами). Нет пингов — внешний сервис сам пришлёт тревогу.
  const ops = ctx.get(OpsService), sys = ctx.get(SystemController);
  await boss.createQueue('heartbeat-ping');
  await boss.schedule('heartbeat-ping', '*/5 * * * *');
  await boss.work('heartbeat-ping', async () => {
    try { await ops.ping(await sys.status()); } catch (e) { console.error('[worker] heartbeat-ping', (e as Error).message); }
  });

  // Пульс воркера: страница «Система» предупреждает, если фоновые задачи перестали выполняться.
  const prisma = ctx.get(PrismaService);
  const beat = () => prisma.appSetting.upsert({ where: { key: 'workerHeartbeat' }, create: { key: 'workerHeartbeat', value: { at: new Date().toISOString(), pid: process.pid } }, update: { value: { at: new Date().toISOString(), pid: process.pid } } }).catch((e) => console.error('[worker] heartbeat', e.message));
  await beat(); setInterval(beat, 60_000).unref();

  // Бот документов (договор -> служебная записка): длинный опрос Telegram, если задан DOC_BOT_TOKEN.
  const docBot = ctx.get(DocBotService);
  void docBot.run();

  // Личные напоминания менеджерам (бот документов): по будням в 9:00 по времени офиса — просроченное и план недели по своим договорам.
  // Каждый включает и выключает их сам: /remind в боте или «Служебные записки» → «Telegram» на сайте.
  await boss.createQueue('bot-reminders');
  await boss.schedule('bot-reminders', '0 9 * * 1-5', undefined, { tz: process.env.APP_TIMEZONE || 'Asia/Tashkent' });
  await boss.work('bot-reminders', async () => {
    try { const r = await docBot.sendReminders(); console.log(`[worker] bot-reminders: отправлено ${r.sent}, нечего напомнить ${r.skipped}`); }
    catch (e) { console.error('[worker] bot-reminders', (e as Error).message); }
  });

  // Суперадминистраторам на телефон и компьютер: утренняя сводка (по будням) и напоминания о сроке оплаты (за 3 дня и в день оплаты).
  const morning = ctx.get(MorningService);
  await boss.createQueue('superadmin-morning');
  await boss.schedule('superadmin-morning', '0 8 * * *', undefined, { tz: process.env.APP_TIMEZONE || 'Asia/Tashkent' });
  await boss.work('superadmin-morning', async () => {
    try { const r = await morning.run(); console.log(`[worker] superadmin-morning: ${r.skipped ? 'уже отправлено сегодня' : `уведомлений ${r.sent}`}`); }
    catch (e) { console.error('[worker] superadmin-morning', (e as Error).message); }
  });

  console.log('[worker] запущен');
  const stop = async () => { docBot.stop(); await boss.stop({ graceful: true }); await ctx.close(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
main().catch((e) => { console.error(e); process.exit(1); });
