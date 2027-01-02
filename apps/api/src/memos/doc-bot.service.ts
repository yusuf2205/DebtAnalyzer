import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';
import { AmendmentsService } from '../contracts/amendments.service';
import { contractScope } from '../common/contract-scope';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { storeBuffer } from '../common/documents';
import { loadConfig, type Config } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { docxText, extractContract, pdfText, type Extracted, type FileKind } from './contract-extract';
import { looksLikePaymentOrder, parsePaymentOrder, type PaymentOrder } from '../payments/payment-order';
import { looksLikeInvoice, parseInvoice, type Invoice } from '../payments/invoice';
import { DeliveryService } from '../contracts/delivery.service';
import { ReportsService } from '../reports/reports.service';
import { pdfBuffer, reportFileName } from '../reports/exporters';
import { purchases, summarize as summarizePrices } from '../prices/prices.controller';
import { scanDocument, scanToInvoice, scanToPaymentOrder } from './doc-scan';
import { PayMatchService, type PayTarget } from '../payments/pay-match.service';
import { DEFAULT_WEEK_BOUNDS, fuzzyFilter, validateBounds, weekOfDate, weekRange, type Week, type WeekBounds } from '@pf/shared';
import { contractTitle, fmtAmount, fmtDateRu, fmtPercent, shownContractNo } from './memo-format';
import { MEMO_MAX_LINES, MemosService, type MemoChoice } from './memos.service';
import { AccessService, type Approver } from './access.service';
import { ReminderService } from './reminder.service';
import { PushService, fromText, urlFromButtons } from '../notifications/push.service';
import type { MemoApprovalService } from './memo-approval.service';

type TgUser = { id: number; username?: string; first_name?: string };
type TgMessage = {
  message_id: number; chat: { id: number; type: string }; from?: TgUser; text?: string; caption?: string;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  photo?: { file_id: string; file_size?: number; width: number; height: number }[];
};
type TgUpdate = { update_id: number; message?: TgMessage; callback_query?: { id: string; from: TgUser; data?: string; message?: TgMessage } };
type Button = { text: string; callback_data: string } | { text: string; web_app: { url: string } } | { text: string; url: string };

/** Черновик в диалоге: найденные договоры, выбранный договор, данные из файла, ожидание своего ввода. */
interface ChatState {
  step: 'idle' | 'apr_reason' | 'payorder' | 'payorder_pick' | 'invoice' | 'invoice_pick' | 'akt' | 'akt_pick' | 'find' | 'exec_set' | 'pick' | 'choose' | 'custom' | 'notfound' | 'c_project' | 'c_exec' | 'plan' | 'plan_date' | 'p_name' | 'p_phone' | 'p_start' | 'amend' | 'amend_amount';
  /** Повторная загрузка: найденный договор с тем же файлом и отложенное создание (заказ, исполнитель) */
  dup?: { id: string; number: string | null; visible: boolean; project: string | null; executor: string | null } | null;
  forceCreate?: boolean;
  /** Платёжка: что прочитано и куда можно отнести оплату */
  payorder?: (PaymentOrder & { file: { filename: string; mime: string; size: number; sha256: string; path: string } }) | null;
  payTargets?: PayTarget[];
  invoice?: (Invoice & { file: { filename: string; mime: string; size: number; sha256: string; path: string } | null }) | null;
  invTargets?: string[];
  aktSuppliers?: string[];
  /** Отклонение служебной записки: ждём причину текстом */
  rejectMemo?: string | null;
  /** Доп. соглашение: новая сумма договора, предложенная пользователю */
  amendAmount?: string | null;
  /** Выбор суммы, отложенный до заполнения данных сотрудника (ФИО, телефон, номер записки) */
  pendingChoice?: MemoChoice | null;
  candidates?: string[];
  contractId?: string;
  extracted?: Extracted | null;
  method?: string;
  documentId?: string | null;
  file?: { filename: string; mime: string; size: number; sha256: string; path: string } | null;
  /** Следующий договор добавляется в эту записку (кнопка «➕ Добавить ещё договор») */
  appendTo?: string | null;
  appendNumber?: string | null;
  /** Поставщик для новой спецификации (тот же, что у прошлых спецификаций договора) */
  supplierHint?: string | null;
  /** Договор выбран пользователем вручную (из списка или номером) — бот запоминает выбор */
  manual?: boolean;
  /** Договор найден по прошлому выбору */
  remembered?: boolean;
  /** Создание договора: ответ про «№ Заказа/Проект» и варианты «Исполнителя» */
  pendingProject?: string | null;
  execList?: string[];
  /** «Исполнитель» подставлен из запомненного, без вопроса */
  execAuto?: boolean;
  /** Срок оплаты по записке: что планировать и предложенные недели */
  planFor?: { contractId: string; amount: string; currency: string; memoNumber: string } | null;
  planWeeks?: { year: number; month: number; week: number }[];
}

const KINDS: Record<string, { kind: FileKind; name: string }> = {
  pdf: { kind: 'pdf', name: 'pdf' }, docx: { kind: 'docx', name: 'docx' }, jpg: { kind: 'image', name: 'jpg' }, jpeg: { kind: 'image', name: 'jpg' }, png: { kind: 'image', name: 'png' },
};
const HELP = [
  '📱 /app — приложение: поиск, долги, план недели, записки, папки Google Drive (или кнопка «Приложение» слева от поля ввода).',
  '',
  'Пришлите договор (PDF, Word .docx или фото/скан) — я найду его в реестре, посчитаю, сколько платить, и подготовлю служебную записку на оплату.',
  'Можно просто написать номер договора, например: 1241Ш',
  '',
  'Команды:',
  '/find текст — найти договор по номеру, поставщику, ИНН или товару',
  '/debt поставщик — долг поставщику по валютам (без названия — общий долг)',
  '/week — что запланировано к оплате на эту неделю (/week next — на следующую)',
  '/memos — мои последние служебные записки и их статус',
  '/pay — провести оплату по платёжке: пришлите PDF платёжного поручения из банк-клиента — я найду заявку и закрою её (платёжку можно прислать и без команды)',
  '/nakl — товар получен: пришлите накладную или счёт-фактуру (PDF или фото) — отмечу поставку датой накладной и приложу её к договору',
  '/akt поставщик — акт сверки с поставщиком в PDF (название или ИНН)',
  '/price товар — по каким ценам и у кого покупали (например: /price кабель)',
  '/remind — утренние напоминания о платежах по моим договорам: включить или выключить',
  '/me — мои ФИО, телефон и номер записок',
  '/exec — сменить «Исполнителя», которого я ставлю в новые договоры',
  '/cancel — отменить текущее действие',
].join('\n');

/** Меню команд в Telegram (кнопка «Меню» рядом с полем ввода). */
export const BOT_COMMANDS = [
  { command: 'app', description: 'Открыть приложение (поиск, долги, папки Drive)' },
  { command: 'find', description: 'Найти договор: номер, поставщик, ИНН, товар' },
  { command: 'debt', description: 'Долг поставщику (без названия — общий)' },
  { command: 'week', description: 'Платежи по плану на эту неделю' },
  { command: 'memos', description: 'Мои служебные записки' },
  { command: 'pay', description: 'Провести оплату по платёжке (PDF или фото)' },
  { command: 'nakl', description: 'Товар получен — по накладной (PDF или фото)' },
  { command: 'akt', description: 'Акт сверки с поставщиком (PDF)' },
  { command: 'price', description: 'История цен по товару' },
  { command: 'remind', description: 'Утренние напоминания: включить или выключить' },
  { command: 'me', description: 'Мои ФИО, телефон, номер записок' },
  { command: 'exec', description: 'Сменить «Исполнителя» для новых договоров' },
  { command: 'cancel', description: 'Отменить текущее действие' },
  { command: 'help', description: 'Что умеет бот' },
];
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MEMO_STATUS: Record<string, string> = { ACTIVE: 'действует', CANCELLED: 'отменена' };
export const tashkentToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.APP_TZ || 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
type BotUser = { id: string; email: string; name: string; permissions: readonly string[] };

/**
 * Бот документов (отдельный Telegram-бот, DOC_BOT_TOKEN): сотрудник присылает договор — бот читает его, находит договор
 * в реестре, предлагает процент к оплате (по графику / остаток / свой) и выпускает служебную записку: PDF + ссылка.
 * Работает только с привязанными пользователями приложения и только в личных чатах; права те же, что в приложении.
 */
@Injectable()
export class DocBotService {
  private log = new Logger('DocBot');
  private stopped = false;
  constructor(private prisma: PrismaService, private memos: MemosService, private auth: AuthService, private audit: AuditService, private access: AccessService, private amendments: AmendmentsService, private reminders: ReminderService, private payMatch: PayMatchService, private delivery: DeliveryService, private reports: ReportsService, private pushes: PushService) {}

  /** Согласование записок: сервис сам пишет через бота, поэтому регистрируется здесь сам (без циклической зависимости). */
  private approvalSvc: MemoApprovalService | null = null;
  useApproval(s: MemoApprovalService) { this.approvalSvc = s; }
  private approval() { if (!this.approvalSvc) throw new Error('согласование записок не подключено'); return this.approvalSvc; }

  private cfg(): Config { return loadConfig(); }
  private base() { const c = this.cfg(); return `${(c.NODE_ENV === 'test' && c.DOC_BOT_API_BASE) || 'https://api.telegram.org'}`; }
  configured() { return !!this.cfg().DOC_BOT_TOKEN; }
  /** Адрес мини-приложения (только https — иначе Telegram его не откроет). */
  appUrl(): string | null { const u = this.memos.appUrl('/tg'); return u && u.startsWith('https://') ? u : null; }

  /**
   * Запрос к Telegram с повтором при сетевом сбое («fetch failed», обрыв соединения): разовый обрыв не должен
   * превращаться во «Внутреннюю ошибку». Ответ Telegram с ошибкой (ok=false) не повторяется. getUpdates повторяет сам цикл опроса.
   */
  private async fetchRetry(url: string, init: () => RequestInit, method: string): Promise<Response> {
    const tries = method === 'getUpdates' ? 1 : 3;
    for (let i = 1; ; i++) {
      try { return await fetch(url, init()); } catch (e) {
        const c = (e as { cause?: { code?: string; message?: string } }).cause;
        if (i >= tries) throw new Error(`Telegram ${method}: сеть недоступна (${c?.code ?? c?.message ?? (e as Error).message})`);
        this.log.warn(`Telegram ${method}: сбой сети (${c?.code ?? (e as Error).message}), повтор ${i}`);
        await new Promise((res) => setTimeout(res, i * 1500));
      }
    }
  }

  async api<T = unknown>(method: string, body?: object, timeoutMs = 20_000): Promise<T> {
    const r = await this.fetchRetry(`${this.base()}/bot${this.cfg().DOC_BOT_TOKEN}/${method}`, () => ({
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(timeoutMs),
    }), method);
    const j = (await r.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
    if (!r.ok || !j?.ok) throw new Error(`Telegram ${method}: ${j?.description ?? `HTTP ${r.status}`}`);
    return j.result as T;
  }

  /**
   * Сообщение сотруднику во все его подключённые Telegram (статус служебной записки и т. п.). Ошибки не выбрасываются:
   * уведомление не должно ломать действие, которое его вызвало. Возвращает, скольким чатам отправлено.
   */
  async notifyUser(userId: string, text: string, buttons?: Button[][]): Promise<number> {
    // ещё и push на телефон/компьютер и колокольчик на сайте — даже если Telegram не подключён
    // кнопка «✅ Согласовать» записки → та же кнопка прямо в push-уведомлении
    const apv = (buttons ?? []).flat().map((b) => ('callback_data' in b ? String(b.callback_data) : '')).find((d) => d.startsWith('apv:'));
    const url = urlFromButtons(buttons);
    await this.pushes.notify(userId, { ...fromText(text), url: apv ? `/memos?approve=${apv.slice(4)}` : url, ...(apv ? { act: { kind: 'memo' as const, id: apv.slice(4), rejectUrl: `/memos?reject=${apv.slice(4)}` } } : {}) });
    if (!this.configured()) return 0;
    const links = await this.prisma.telegramLink.findMany({ where: { userId }, select: { chatId: true } });
    let sent = 0;
    for (const l of links) {
      try { await this.send(Number(l.chatId), text, buttons); sent++; } catch (e) { this.log.warn(`уведомление → ${userId}: ${(e as Error).message}`); }
    }
    return sent;
  }

  /** Тревога о проблемах системы — администраторам (право «Настройки»), подключившим Telegram; skip — чаты, которым уже отправлено другим ботом. */
  /** Личное сообщение сотруднику в его Telegram (код входа и т. п.). false — Telegram не подключён или бот не настроен. */
  async sendToUser(userId: string, text: string): Promise<boolean> {
    if (!this.configured()) return false;
    let sent = false;
    for (const l of await this.prisma.telegramLink.findMany({ where: { userId }, select: { chatId: true } })) {
      try { await this.send(Number(l.chatId), text); sent = true; } catch (e) { this.log.warn(`сообщение → ${userId}: ${(e as Error).message}`); }
    }
    return sent;
  }

  async hasTelegram(userId: string) { return this.configured() && (await this.prisma.telegramLink.count({ where: { userId } })) > 0; }

  async notifyAdmins(text: string, skip: Set<string> = new Set()): Promise<number> {
    // push и колокольчик — администраторам, включившим уведомления на телефоне или компьютере
    for (const u of await this.prisma.user.findMany({ where: { isActive: true, deletedAt: null, pushSubscriptions: { some: {} } }, select: { id: true } })) {
      const a = await this.auth.userWithPermissions(u.id);
      if (a?.permissions.includes('settings.manage')) await this.pushes.notify(u.id, { ...fromText(text), url: '/system' });
    }
    if (!this.configured()) return 0;
    let sent = 0;
    for (const l of await this.prisma.telegramLink.findMany({ select: { chatId: true, userId: true } })) {
      if (skip.has(String(l.chatId))) continue;
      const a = await this.auth.userWithPermissions(l.userId);
      if (!a?.permissions.includes('settings.manage')) continue;
      try { await this.send(Number(l.chatId), text); sent++; } catch (e) { this.log.warn(`тревога → ${l.userId}: ${(e as Error).message}`); }
    }
    return sent;
  }

  /** Утренние напоминания: каждому, у кого они включены и есть что напомнить. */
  async sendReminders(): Promise<{ sent: number; skipped: number }> {
    let sent = 0, skipped = 0;
    const chats = this.configured() ? await this.reminders.recipients() : [];
    // и тем, кто включил push (без Telegram): напоминание придёт на телефон или компьютер
    const pushOnly = await this.prisma.user.findMany({ where: { isActive: true, deletedAt: null, botReminders: true, pushSubscriptions: { some: {} } }, select: { id: true } });
    const users = [...new Set([...chats.map((l) => l.userId), ...pushOnly.map((u) => u.id)])];
    for (const uid of users) {
      try {
        const user = await this.auth.userWithPermissions(uid);
        if (!user || !user.permissions.includes('payments.create')) { skipped++; continue; }
        const msg = await this.reminderMessage(user);
        if (!msg) { skipped++; continue; }
        await this.pushes.notify(uid, { ...fromText(msg.text), url: '/dashboard' });
        for (const l of chats.filter((c) => c.userId === uid)) { await this.send(Number(l.chatId), msg.text, msg.buttons); sent++; }
      } catch (e) { this.log.warn(`напоминание → ${uid}: ${(e as Error).message}`); }
    }
    return { sent, skipped };
  }

  private async reminderMessage(user: { id: string; name: string }) {
    const r = await this.reminders.build(user.id);
    const text = this.reminders.text(user.name, r);
    if (!text) return null;
    const buttons: Button[][] = this.reminders.buttons(r).map((x) => [{ text: `📝 Записка: №${shownContractNo(x.number).slice(0, 20) || '—'} · ${x.supplier.slice(0, 25)}`, callback_data: `memo:${x.contractId}` }]);
    buttons.push(...r.undelivered.slice(0, 5).map((x) => [{ text: `📦 Товар получен: №${shownContractNo(x.number).slice(0, 20) || '—'} · ${x.supplier.slice(0, 22)}`, callback_data: `dlv:${x.contractId}` }]));
    buttons.push([{ text: '🔕 Выключить напоминания', callback_data: 'rem:off' }]);
    return { text, buttons };
  }

  /** /remind и кнопки rem:on / rem:off / rem:now — сотрудник сам включает и выключает напоминания. */
  private async remind(chatId: number, user: BotUser, action: 'show' | 'on' | 'off' | 'now') {
    if (action === 'on' || action === 'off') {
      await this.prisma.user.update({ where: { id: user.id }, data: { botReminders: action === 'on' } });
      await this.audit.log({ userId: user.id, userEmail: user.email, action: 'telegram.reminders', entity: 'User', entityId: user.id, after: { botReminders: action === 'on' }, meta: { via: 'bot' } });
    }
    if (action === 'now') {
      const msg = await this.reminderMessage(user);
      return msg ? this.send(chatId, msg.text, msg.buttons) : this.send(chatId, '✅ Напоминать нечего: просроченных платежей и платежей по плану на эту неделю по вашим договорам нет.');
    }
    const on = (await this.prisma.user.findUnique({ where: { id: user.id }, select: { botReminders: true } }))?.botReminders ?? false;
    const head = action === 'on' ? '🔔 Напоминания включены.' : action === 'off' ? '🔕 Напоминания выключены. Включить снова — /remind.' : on ? '🔔 Напоминания включены.' : '🔕 Напоминания выключены.';
    return this.send(chatId, `${head}
По будням в 9:00 я присылаю, что просрочено и что по плану на этой неделе по вашим договорам (если есть что напомнить). Включить или выключить можно и на сайте: «Служебные записки» → «Telegram».`,
      [[on ? { text: '🔕 Выключить', callback_data: 'rem:off' } : { text: '🔔 Включить', callback_data: 'rem:on' }, { text: '👀 Показать сейчас', callback_data: 'rem:now' }]]);
  }

  private send(chatId: number, text: string, buttons?: Button[][]) {
    return this.api('sendMessage', { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true, ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}) });
  }

  private async sendPdf(chatId: number, buf: Buffer, filename: string, caption: string) {
    const fd = new FormData();
    fd.append('chat_id', String(chatId));
    fd.append('caption', caption.slice(0, 1000));
    fd.append('document', new Blob([new Uint8Array(buf)], { type: 'application/pdf' }), filename);
    const r = await this.fetchRetry(`${this.base()}/bot${this.cfg().DOC_BOT_TOKEN}/sendDocument`, () => ({ method: 'POST', body: fd, signal: AbortSignal.timeout(60_000) }), 'sendDocument');
    const j = (await r.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
    if (!r.ok || !j?.ok) throw new Error(`Telegram sendDocument: ${j?.description ?? `HTTP ${r.status}`}`);
  }

  /** Имя бота для ссылки привязки t.me/<бот>?start=<код> (кэшируется). */
  private username: string | null = null;
  async botUsername(): Promise<string | null> {
    if (!this.configured()) return null;
    if (this.username) return this.username;
    try { this.username = (await this.api<{ username?: string }>('getMe')).username ?? null; } catch { /* нет сети — покажем только код */ }
    return this.username;
  }

  // ───────── Опрос ─────────

  /** Длинный опрос getUpdates (в воркере). Смещение хранится в БД, чтобы после перезапуска не обработать сообщения повторно. */
  async run() {
    if (!this.configured()) return;
    this.log.log('бот документов запущен');
    try { await this.api('deleteWebhook', { drop_pending_updates: false }); } catch (e) { this.log.warn((e as Error).message); }
    try { await this.api('setMyCommands', { commands: BOT_COMMANDS }); } catch (e) { this.log.warn((e as Error).message); }
    // Кнопка «Приложение» слева от поля ввода — мини-приложение /tg (Telegram открывает только https)
    const app = this.appUrl();
    if (app) { try { await this.api('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Приложение', web_app: { url: app } } }); } catch (e) { this.log.warn((e as Error).message); } }
    while (!this.stopped) {
      try { await this.pollOnce(25); }
      catch (e) { this.log.warn((e as Error).message); await new Promise((r) => setTimeout(r, 5000)); }
    }
  }
  stop() { this.stopped = true; }

  async pollOnce(timeoutSec = 0) {
    const st = await this.prisma.appSetting.findUnique({ where: { key: 'docBotOffset' } });
    const offset = (st?.value as { offset?: number } | null)?.offset ?? 0;
    const updates = await this.api<TgUpdate[]>('getUpdates', { offset, timeout: timeoutSec, allowed_updates: ['message', 'callback_query'] }, (timeoutSec + 15) * 1000);
    for (const u of updates) {
      try { await this.handle(u); } catch (e) { this.log.error(`update ${u.update_id}: ${(e as Error).message}`); }
      await this.prisma.appSetting.upsert({ where: { key: 'docBotOffset' }, create: { key: 'docBotOffset', value: { offset: u.update_id + 1 } }, update: { value: { offset: u.update_id + 1 } } });
    }
    return updates.length;
  }

  // ───────── Обработка ─────────

  private async state(chatId: number): Promise<ChatState> {
    const s = await this.prisma.botChat.findUnique({ where: { chatId: BigInt(chatId) } });
    return (s?.state as unknown as ChatState) ?? { step: 'idle' };
  }
  private async setState(chatId: number, st: ChatState) {
    const value = st as unknown as Prisma.InputJsonValue;
    await this.prisma.botChat.upsert({ where: { chatId: BigInt(chatId) }, create: { chatId: BigInt(chatId), state: value }, update: { state: value } });
  }

  private async userFor(tgUserId: number) {
    const link = await this.prisma.telegramLink.findUnique({ where: { telegramUserId: BigInt(tgUserId) } });
    if (!link) return null;
    return this.auth.userWithPermissions(link.userId);
  }

  async handle(u: TgUpdate) {
    const cq = u.callback_query;
    const msg = cq?.message ?? u.message;
    if (!msg || msg.chat.type !== 'private') return; // только личные чаты
    const from = cq?.from ?? msg.from;
    if (!from) return;
    const chatId = msg.chat.id;
    if (cq) await this.api('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => undefined);

    // Привязка: /start <код>
    const text = (u.message?.text ?? '').trim();
    if (text.startsWith('/start')) {
      const code = text.split(/\s+/)[1];
      if (code) return this.link(chatId, from, code);
    }
    const user = await this.userFor(from.id);
    if (!user) return this.notLinked(chatId, from.id);

    try {
      // Заявки на доступ: «одобрить с ролью» / «отклонить» — у администратора, независимо от права на записки
      if (cq?.data && /^ac[cr]:/.test(cq.data)) return await this.onAccessButton(chatId, user, cq.data);
      // Согласование служебных записок — у согласующих, даже без права на записки
      if (cq?.data && /^ap[vx]:/.test(cq.data)) return await this.onApprovalButton(chatId, user, cq.data);
      if (text && !text.startsWith('/')) {
        const st0 = await this.state(chatId);
        if (st0.step === 'apr_reason' && st0.rejectMemo) return await this.rejectWithReason(chatId, user, st0.rejectMemo, text);
      }
      // Акт сверки — всем, кто видит контрагентов (и бухгалтерам без права на записки)
      if (user.permissions.includes('suppliers.view')) {
        const akt = /^\/akt(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
        if (akt) return await this.askAct(chatId, user, (akt[1] ?? '').trim());
        if (cq?.data?.startsWith('akt:')) return await this.sendAct(chatId, user, cq.data.slice(4));
        if (text && !text.startsWith('/') && (await this.state(chatId)).step === 'akt') return await this.askAct(chatId, user, text.trim());
      }
      if (!user.permissions.includes('payments.create')) {
        // Роль без записок (просмотр, финансы, администратор): всё, что доступно роли, — в приложении
        const app = this.appUrl();
        return await this.send(chatId, `Здравствуйте, ${user.name}!\nВсё, что доступно вашей роли, — в приложении: кнопка «Приложение» слева от поля ввода или ниже.${app ? '' : '\n(Приложение недоступно: на сервере не задан адрес сайта с https.)'}`, app ? [[{ text: '📱 Открыть приложение', web_app: { url: app } }]] : undefined);
      }
      if (cq?.data) return await this.onButton(chatId, user, cq.data);
      if (u.message?.document || u.message?.photo) return await this.onFile(chatId, user, u.message);
      if (text === '/start' || text === '/help') return await this.send(chatId, `Здравствуйте, ${user.name}!\n${HELP}`, this.appUrl() ? [[{ text: '📱 Открыть приложение', web_app: { url: this.appUrl()! } }]] : undefined);
      if (/^\/app(?:@\w+)?$/i.test(text)) {
        const app = this.appUrl();
        return await this.send(chatId, app ? '📱 Приложение: поиск договоров, долги, план недели, мои записки, папки поставщиков в Google Drive, «Исполнитель».' : 'Приложение недоступно: на сервере не задан адрес сайта (APP_BASE_URL с https).', app ? [[{ text: '📱 Открыть приложение', web_app: { url: app } }]] : undefined);
      }
      if (text === '/cancel') { await this.setState(chatId, { step: 'idle' }); return await this.send(chatId, 'Отменено.'); }
      if (/^\/remind(?:@\w+)?$/i.test(text)) return await this.remind(chatId, user, 'show');
      if (/^\/pay(?:@\w+)?$/i.test(text)) { await this.setState(chatId, { step: 'payorder' }); return await this.send(chatId, '💳 Пришлите платёжное поручение — PDF (или Word) из банк-клиента. Я прочитаю сумму, дату и ИНН получателя, найду согласованную заявку или договор и проведу оплату.'); }
      if (/^\/nakl(?:@\w+)?$/i.test(text)) {
        if (!user.permissions.includes('contracts.manage')) return await this.send(chatId, 'Отметить поставку может сотрудник с правом вести договоры.');
        await this.setState(chatId, { step: 'invoice' });
        return await this.send(chatId, '🚚 Пришлите накладную, счёт-фактуру или ТТН — PDF, Word или фото. Я найду договор поставщика, отмечу «Товар получен» датой накладной и приложу её к договору.');
      }
      const cmd = /^\/(find|debt|week|memos|price)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
      if (cmd) return await this.command(chatId, user, cmd[1]!.toLowerCase(), (cmd[2] ?? '').trim());
      if (text) return await this.onText(chatId, user, text);
    } catch (e) {
      const m = e instanceof HttpException ? (typeof e.getResponse() === 'object' ? (e.getResponse() as { message?: string }).message ?? e.message : e.message) : 'Внутренняя ошибка — попробуйте ещё раз.';
      if (!(e instanceof HttpException)) this.log.error((e as Error).stack ?? String(e));
      return this.send(chatId, `⚠ ${m}`);
    }
  }

  /** Telegram не подключён: войти своим логином сайта или подать заявку на доступ — в мини-приложении. */
  private async notLinked(chatId: number, tgUserId: number) {
    const app = this.appUrl();
    const req = await this.access.lastRequest(String(tgUserId));
    const status = req?.status === 'PENDING' ? `\n\n🕓 Ваша заявка на доступ (${req.name}, ${req.email}) ждёт одобрения администратора — я сообщу, как только её рассмотрят.`
      : req?.status === 'REJECTED' ? `\n\n✖ Заявка на доступ отклонена${req.rejectReason ? `: ${req.rejectReason}` : ''}. Можно подать новую.` : '';
    return this.send(chatId,
      `Здравствуйте! Это бот Procurement Finance. Этот Telegram ещё не подключён.\n\n• Есть доступ к сайту — нажмите «Войти или зарегистрироваться» и войдите своей почтой и паролем: Telegram подключится сам.\n• Новый сотрудник — там же «Я новый сотрудник»: заполните ФИО и почту, администратор одобрит заявку.${status}`,
      app ? [[{ text: '📝 Войти или зарегистрироваться', web_app: { url: app } }]] : undefined);
  }

  /** Новая заявка на доступ → всем, кто может одобрять (право users.manage и подключён Telegram): кнопки ролей и «Отклонить». */
  async notifyAccessRequest(r: { id: string; name: string; email: string; phone: string | null; note: string | null; username: string | null }) {
    if (!this.configured()) return 0;
    const links = await this.prisma.telegramLink.findMany({ select: { chatId: true, userId: true } });
    let sent = 0;
    for (const l of links) {
      const a = await this.auth.userWithPermissions(l.userId);
      if (!a?.permissions.includes('users.manage')) continue;
      const roles = await this.access.roleChoices(a);
      const rows: Button[][] = [];
      for (let i = 0; i < roles.length; i += 2) rows.push(roles.slice(i, i + 2).map((c, j) => ({ text: `✅ ${c.label}`, callback_data: `acc:${r.id}:${i + j}` })));
      rows.push([{ text: '✖ Отклонить', callback_data: `acr:${r.id}` }]);
      try {
        await this.send(Number(l.chatId), `🆕 Заявка на доступ\n${r.name}\n✉ ${r.email}${r.phone ? `\n📞 ${r.phone}` : ''}${r.note ? `\n💬 ${r.note}` : ''}${r.username ? `\nTelegram: @${r.username}` : ''}\n\nС какой ролью открыть доступ?`, rows);
        sent++;
      } catch (e) { this.log.warn(`заявка на доступ → ${l.userId}: ${(e as Error).message}`); }
    }
    return sent;
  }

  /** Сотруднику — итог по его заявке. */
  async notifyApplicant(chatId: bigint | number, approved: { roleLabel: string } | null, reason?: string | null) {
    if (!this.configured()) return;
    const app = this.appUrl();
    const text = approved
      ? `✅ Доступ открыт! Роль: ${approved.roleLabel}.\nОткройте приложение — кнопка «Приложение» слева от поля ввода или ниже. Пароль для сайта можно задать в приложении: «Настройки» → «Пароль для сайта».`
      : `✖ Заявка на доступ отклонена${reason ? `: ${reason}` : ''}.`;
    try { await this.send(Number(chatId), text, approved && app ? [[{ text: '📱 Открыть приложение', web_app: { url: app } }]] : undefined); }
    catch (e) { this.log.warn(`итог заявки: ${(e as Error).message}`); }
  }

  private async onAccessButton(chatId: number, user: { id: string; email: string; name: string; role: Approver['role']; permissions: readonly string[] }, data: string) {
    const [kind, id, idx] = data.split(':');
    if (kind === 'acr') {
      const r = await this.access.reject(user, id!, null);
      await this.notifyApplicant(r.chatId, null);
      return this.send(chatId, `✖ Заявка отклонена: ${r.name} (${r.email}).`);
    }
    const role = (await this.access.roleChoices(user))[Number(idx)];
    if (!role) return this.send(chatId, 'Список ролей изменился — откройте заявку в приложении: «Управление» → «Заявки на доступ».');
    const res = await this.access.approve(user, id!, role.key);
    await this.notifyApplicant(res.request.chatId, { roleLabel: res.roleLabel });
    return this.send(chatId, `✅ Доступ открыт: ${res.user.name} (${res.user.email}) — ${res.roleLabel}. Telegram подключён, сотруднику отправлено сообщение.`);
  }

  /** ✅ Согласовать / ✖ Отклонить служебную записку (apv:<id> / apx:<id>). */
  private async onApprovalButton(chatId: number, user: BotUser & { role: string }, data: string) {
    const [kind, memoId] = data.split(':');
    if (kind === 'apx') {
      const m = await this.prisma.paymentMemo.findUnique({ where: { id: memoId }, select: { number: true } });
      if (!m) return this.send(chatId, 'Записка не найдена.');
      await this.setState(chatId, { step: 'apr_reason', rejectMemo: memoId });
      return this.send(chatId, `✖ Отклонение записки ${m.number}. Напишите причину одним сообщением (её увидит автор). Передумали — /cancel.`);
    }
    const r = await this.approval().decide(memoId!, user, 'approve', null, 'bot');
    return this.send(chatId, r.next ? `✅ Записка ${r.number}: ваш шаг «${r.title}» согласован. Записка передана следующему согласующему.` : `✅ Записка ${r.number} согласована${r.title ? ` (последний шаг — «${r.title}»)` : ''}. Автору отправлено сообщение, бухгалтерия может оплачивать.`);
  }

  private async rejectWithReason(chatId: number, user: BotUser & { role: string }, memoId: string, reason: string) {
    await this.setState(chatId, { step: 'idle' });
    const r = await this.approval().decide(memoId, user, 'reject', reason, 'bot');
    return this.send(chatId, `✖ Записка ${r.number} отклонена. Причина отправлена автору.`);
  }

  private async link(chatId: number, from: TgUser, code: string) {
    const c = await this.prisma.botLinkCode.findUnique({ where: { code } });
    if (!c || c.expiresAt < new Date()) return this.send(chatId, 'Код недействителен или устарел. Получите новый в приложении: «Служебные записки» → «Подключить Telegram».');
    const user = await this.auth.userWithPermissions(c.userId);
    if (!user) return this.send(chatId, 'Пользователь отключён.');
    await this.prisma.$transaction([
      this.prisma.telegramLink.upsert({ where: { telegramUserId: BigInt(from.id) }, create: { telegramUserId: BigInt(from.id), chatId: BigInt(chatId), userId: user.id, username: from.username ?? null }, update: { chatId: BigInt(chatId), userId: user.id, username: from.username ?? null } }),
      this.prisma.botLinkCode.delete({ where: { code } }),
    ]);
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'telegram.link', entity: 'TelegramLink', entityId: String(from.id), meta: { username: from.username ?? null } });
    return this.send(chatId, `Готово: вы вошли как ${user.name}.\n${HELP}`);
  }

  private async download(fileId: string): Promise<Buffer> {
    const f = await this.api<{ file_path?: string }>('getFile', { file_id: fileId });
    if (!f.file_path) throw new BadRequestException('Telegram не отдал файл (больше 20 МБ?)');
    const r = await this.fetchRetry(`${this.base()}/file/bot${this.cfg().DOC_BOT_TOKEN}/${f.file_path}`, () => ({ signal: AbortSignal.timeout(60_000) }), 'getFile');
    if (!r.ok) throw new Error(`скачивание файла: HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }

  private async onFile(chatId: number, user: { id: string; email: string; name: string; permissions: readonly string[] }, m: TgMessage) {
    const maxMb = Math.min(this.cfg().MAX_UPLOAD_MB, 20);
    let fileId: string, name: string, size: number | undefined;
    if (m.document) {
      const ext = (m.document.file_name ?? '').split('.').pop()?.toLowerCase() ?? '';
      if (!KINDS[ext]) return this.send(chatId, 'Поддерживаются PDF, Word (.docx) и фото (JPG/PNG).');
      fileId = m.document.file_id; name = m.document.file_name!; size = m.document.file_size;
    } else {
      const p = [...(m.photo ?? [])].sort((a, b) => b.width * b.height - a.width * a.height)[0]!;
      fileId = p.file_id; name = `photo-${Date.now()}.jpg`; size = p.file_size;
    }
    if (size && size > maxMb * 1024 * 1024) return this.send(chatId, `Файл больше ${maxMb} МБ.`);
    const ext = name.split('.').pop()!.toLowerCase();
    await this.api('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => undefined);
    await this.send(chatId, '📄 Читаю файл…');
    const buf = await this.download(fileId);
    // Платёжное поручение и накладная (по команде /pay, /nakl или по заголовку документа) — не договор
    const st0 = await this.state(chatId);
    const own = async () => this.cfg().OWN_INN || (await this.memos.template()).ownInn || null;
    const text = ext === 'pdf' || ext === 'docx' ? await (ext === 'pdf' ? pdfText(buf) : docxText(buf)).catch(() => '') : '';
    if (text.trim()) {
      if (st0.step === 'payorder' || (st0.step !== 'invoice' && looksLikePaymentOrder(text))) return this.onPaymentOrder(chatId, user, buf, name, parsePaymentOrder(text, await own()));
      if (st0.step === 'invoice' || looksLikeInvoice(text)) return this.onInvoice(chatId, user, buf, name, parseInvoice(text, await own()));
    } else if (ext !== 'docx' && (st0.step === 'payorder' || st0.step === 'invoice' || this.cfg().ANTHROPIC_API_KEY)) {
      // Фото или скан: ИИ определяет, что это, и читает платёжку или накладную (договор — дальше, своей схемой)
      const r = await scanDocument(this.cfg(), buf, ext === 'pdf' ? 'pdf' : 'image', ext === 'png' ? 'image/png' : ext === 'pdf' ? 'application/pdf' : 'image/jpeg', await own());
      const type = st0.step === 'payorder' ? 'payment_order' : st0.step === 'invoice' ? 'invoice' : r.scan?.docType;
      if (!r.scan && (st0.step === 'payorder' || st0.step === 'invoice')) return this.send(chatId, `⚠ ${r.warning ?? 'Не удалось прочитать фото.'} Пришлите PDF из банк-клиента или ЭСФ.`);
      if (r.scan && type === 'payment_order') return this.onPaymentOrder(chatId, user, buf, name, scanToPaymentOrder(r.scan), true);
      if (r.scan && type === 'invoice') return this.onInvoice(chatId, user, buf, name, scanToInvoice(r.scan), true);
    }
    const file = await storeBuffer(buf, name, this.cfg().UPLOAD_DIR);
    const ownInn = this.cfg().OWN_INN || (await this.memos.template()).ownInn || null;
    const r = await extractContract(this.cfg(), buf, KINDS[ext]!.kind, file.mime, ownInn, m.document?.file_name ?? null);
    const ex = r.data;
    const found = [
      ex.amendmentNo && `📑 Доп. соглашение №${ex.amendmentNo}${ex.amendmentDate ? ` от ${fmtDateRu(ex.amendmentDate)}` : ''}${ex.amountDelta ? ` (сумма ${Number(ex.amountDelta) > 0 ? '+' : '−'}${fmtAmount(String(Math.abs(Number(ex.amountDelta))))})` : ''}`,
      ex.specNo && `Спецификация №${ex.specNo}${ex.specDate ? ` от ${fmtDateRu(ex.specDate)}` : ''}`,
      ex.contractNumber && `Договор № ${ex.contractNumber}${ex.contractDate ? ` от ${fmtDateRu(ex.contractDate)}` : ''}${r.fromFilename ? ' (из названия файла)' : ''}`,
      ex.supplierName && `${ex.supplierName}${ex.supplierInn ? `, ИНН ${ex.supplierInn}` : ''}`,
      ex.requisites && [ex.requisites.mfo && `МФО ${ex.requisites.mfo}`, ex.requisites.account && `р/с ${ex.requisites.account}`, ex.requisites.bank].filter(Boolean).length
        ? `реквизиты: ${[ex.requisites.mfo && `МФО ${ex.requisites.mfo}`, ex.requisites.account && `р/с ${ex.requisites.account}`, ex.requisites.bank?.slice(0, 80)].filter(Boolean).join(', ')}` : null,
      ex.amount && `сумма ${fmtAmount(ex.amount)} ${ex.currency ?? ''}`.trim(),
      ex.paymentTerms.length && `график: ${ex.paymentTerms.map((t) => `${fmtPercent(t.percent)} %${t.label ? ` ${t.label}` : ''}`).join(' → ')}`,
    ].filter(Boolean);
    if (r.warning) await this.send(chatId, `⚠ ${r.warning}`);
    if (found.length) await this.send(chatId, `Из файла${r.method === 'ai' ? '' : ' (по тексту)'}:\n• ${found.join('\n• ')}`);
    const prev = await this.state(chatId);
    const base: ChatState = { step: 'idle', extracted: ex, method: r.method, file, appendTo: prev.appendTo ?? null, appendNumber: prev.appendNumber ?? null };
    if (!ex.contractNumber) { await this.setState(chatId, { ...base, step: 'notfound' }); return this.send(chatId, 'Номер договора не найден в файле. Напишите его сообщением, например: 1241Ш'); }
    return this.lookup(chatId, user, ex.contractNumber, base);
  }

  /** «📦 Товар получен» из напоминания: отметка поставки по своему (видимому) договору. */
  private async markDelivered(chatId: number, user: BotUser, contractId: string) {
    const c = await this.prisma.contract.findFirst({ where: { AND: [{ id: contractId }, contractScope(user as never)] }, select: { id: true, number: true, deliveredAt: true, supplier: { select: { name: true } } } });
    if (!c) return this.send(chatId, 'Договор не найден.');
    if (c.deliveredAt) return this.send(chatId, `📦 Поставка по №${shownContractNo(c.number) || '—'} уже отмечена.`);
    await this.prisma.contract.update({ where: { id: c.id }, data: { deliveredAt: new Date(), deliveredById: user.id, deliveryNote: 'отмечено в Telegram' } });
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'contract.delivery', entity: 'Contract', entityId: c.id, before: { deliveredAt: null }, after: { delivered: true, note: 'отмечено в Telegram' }, meta: { via: 'doc-bot' } });
    return this.send(chatId, `📦 Отмечено: товар по №${shownContractNo(c.number) || '—'} (${c.supplier.name}) получен. Напоминаний по нему больше не будет.`);
  }

  /** Платёжка: читаем, ищем заявку/договор поставщика-получателя, предлагаем провести. */
  private async onPaymentOrder(chatId: number, user: BotUser, buf: Buffer, name: string, po: PaymentOrder, byAi = false) {
    const head = `💳 Платёжное поручение${po.docNo ? ` № ${po.docNo}` : ''}${po.date ? ` от ${fmtDateRu(po.date)}` : ''}${byAi ? ' (прочитано с фото — проверьте сумму)' : ''}`;
    if (!po.amount) return this.send(chatId, `${head}
⚠ Не нашёл сумму. Проведите оплату на сайте: «Платежи» → «Новый платёж».`);
    if (!po.recipientInn) return this.send(chatId, `${head}
Сумма ${fmtAmount(po.amount)} ${po.currency}
⚠ Не нашёл ИНН получателя — не понимаю, кому оплата.`);
    const sup = await this.payMatch.supplierByInn(po.recipientInn);
    if (!sup) return this.send(chatId, `${head}
Сумма ${fmtAmount(po.amount)} ${po.currency}, получатель ИНН ${po.recipientInn}
⚠ Контрагента с таким ИНН нет в приложении.`);
    const targets = (await this.payMatch.targets(sup.id, po.amount, po.currency, user as never)).slice(0, 8);
    const info = `${head}
${sup.name} (ИНН ${po.recipientInn}) — ${fmtAmount(po.amount)} ${po.currency}${po.purpose ? `
Назначение: ${po.purpose.slice(0, 200)}` : ''}`;
    if (!targets.length) return this.send(chatId, `${info}

⚠ Нет согласованной заявки на эту сумму и договора этого поставщика с долгом не меньше суммы. Проведите оплату на сайте: «Платежи» → «Новый платёж».`);
    const file = await storeBuffer(buf, name, this.cfg().UPLOAD_DIR);
    await this.setState(chatId, { step: 'payorder_pick', payorder: { ...po, file }, payTargets: targets });
    const label = (t: PayTarget) => t.kind === 'request' ? `✅ Заявка: №${shownContractNo(t.contractNo).slice(0, 22) || '—'} — ${fmtAmount(t.amount)}` : `✅ Договор №${shownContractNo(t.contractNo).slice(0, 22) || '—'} (долг ${fmtAmount(t.debt)})`;
    const lead = targets[0]!.kind === 'request' ? (targets.length === 1 ? 'Нашёл согласованную заявку на эту сумму. Провести оплату и закрыть заявку?' : 'Несколько заявок на эту сумму — выберите, какую закрыть:') : 'Заявки на эту сумму нет. Отнести оплату на договор:';
    return this.send(chatId, `${info}

${lead}`, [...targets.map((t, i) => [{ text: label(t), callback_data: `pot:${i}` }]), [{ text: '✖ Отмена', callback_data: 'cancel' }]]);
  }

  /** Накладная: ищем договор поставщика, предлагаем отметить «Товар получен» датой накладной. */
  private async onInvoice(chatId: number, user: BotUser, buf: Buffer, name: string, inv: Invoice, byAi = false) {
    if (!user.permissions.includes('contracts.manage')) return this.send(chatId, 'Отметить поставку может сотрудник с правом вести договоры.');
    const head = [`🚚 Накладная${inv.docNo ? ` № ${inv.docNo}` : ''}${inv.date ? ` от ${fmtDateRu(inv.date)}` : ''}${byAi ? ' (прочитано с фото)' : ''}`,
      (inv.supplierName || inv.supplierInn) && `Поставщик: ${[inv.supplierName, inv.supplierInn && `ИНН ${inv.supplierInn}`].filter(Boolean).join(', ')}`,
      inv.contractNumber && `Договор: №${inv.contractNumber}${inv.contractDate ? ` от ${fmtDateRu(inv.contractDate)}` : ''}`,
      inv.amount && `Сумма: ${fmtAmount(inv.amount)} ${inv.currency}`].filter(Boolean).join('\n');
    const list = await this.delivery.candidates(user as never, inv);
    if (!list.length) return this.send(chatId, `${head}\n\n⚠ Не нашёл договор: ${inv.supplierInn ? 'у поставщика с этим ИНН нет ваших действующих договоров' : 'в накладной нет ИНН поставщика и номера договора из реестра'}. Отметьте поставку в карточке договора на сайте.`);
    const file = await storeBuffer(buf, name, this.cfg().UPLOAD_DIR);
    await this.setState(chatId, { step: 'invoice_pick', invoice: { ...inv, file }, invTargets: list.map((c) => c.id) });
    const lead = list[0]!.numberMatch ? 'Нашёл договор из накладной. Отметить «Товар получен»?' : 'По какому договору поставка?';
    return this.send(chatId, `${head}${inv.date ? '' : '\n⚠ Дата в накладной не найдена — поставлю сегодняшнюю.'}\n\n${lead}`,
      [...list.map((c, i) => [{ text: `📦 №${shownContractNo(c.number).slice(0, 22) || '—'} · ${fmtAmount(c.amount)} ${c.currency}${c.deliveredAt ? ' · уже отмечен' : c.paid ? ' · оплачен' : ''}`, callback_data: `nkl:${i}` }]), [{ text: '✖ Отмена', callback_data: 'cancel' }]]);
  }

  private async markByInvoice(chatId: number, user: BotUser, st: ChatState, i: number) {
    const id = st.invTargets?.[i], inv = st.invoice;
    if (!id || !inv) return this.send(chatId, 'Вариант устарел — пришлите накладную ещё раз.');
    await this.setState(chatId, { step: 'idle' });
    const { file, ...data } = inv;
    const r = await this.delivery.mark(user as never, id, data, file, 'doc-bot');
    return this.send(chatId, `📦 Товар получен: №${r.number || '—'} (${r.supplier}) — ${fmtDateRu(r.date)}. ${r.note}. Накладная приложена к договору${r.wasDelivered ? ' (отметка поставки обновлена)' : ''}. Напоминаний о поставке по нему больше не будет.`);
  }

  /** /akt поставщик — найти контрагента (название, ИНН, номер договора) и прислать акт сверки. */
  private async askAct(chatId: number, user: BotUser, arg: string) {
    if (arg.length < 2) { await this.setState(chatId, { step: 'akt' }); return this.send(chatId, '📄 Акт сверки — с кем? Напишите название поставщика или ИНН, например: Sharif'); }
    const found = await this.memos.botSearch(arg, user);
    const sups = [...new Map(found.map((c) => [c.supplier.id, c.supplier.name])).entries()].slice(0, 8);
    if (!sups.length) { await this.setState(chatId, { step: 'idle' }); return this.send(chatId, `Поставщик «${arg}» не найден.`); }
    if (sups.length === 1) { await this.setState(chatId, { step: 'idle' }); return this.sendAct(chatId, user, sups[0]![0]); }
    await this.setState(chatId, { step: 'akt_pick', aktSuppliers: sups.map(([id]) => id) });
    return this.send(chatId, `Нашёл несколько поставщиков по «${arg}» — с кем акт сверки?`, [...sups.map(([id, n]) => [{ text: `📄 ${n.slice(0, 50)}`, callback_data: `akt:${id}` }]), [{ text: '✖ Отмена', callback_data: 'cancel' }]]);
  }

  private async sendAct(chatId: number, user: BotUser, supplierId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(supplierId)) return this.send(chatId, 'Поставщик не найден.');
    await this.api('sendChatAction', { chat_id: chatId, action: 'upload_document' }).catch(() => undefined);
    const rep = await this.reports.statement(user, supplierId, { asOf: tashkentToday() });
    const sup = await this.prisma.supplier.findUniqueOrThrow({ where: { id: supplierId }, select: { name: true, taxId: true } });
    const debt = new Map<string, number>(), paid = new Map<string, number>();
    for (const r of rep.rows) { const c = String(r.currency); debt.set(c, (debt.get(c) ?? 0) + Number(r.debt ?? 0)); paid.set(c, (paid.get(c) ?? 0) + Number(r.paid ?? 0)); }
    const cur = (m: Map<string, number>) => [...m].map(([k, v]) => `${fmtAmount(v.toFixed(2))} ${k}`).join(' + ') || '0';
    await this.audit.log({ userId: user.id, userEmail: user.email, action: 'export.report', entity: 'Report', entityId: 'supplier-statement', meta: { format: 'pdf', via: 'doc-bot', filters: { supplierId, asOf: rep.asOf }, rows: rep.rows.length } });
    return this.sendPdf(chatId, await pdfBuffer(rep), reportFileName(rep, 'pdf'),
      `📄 Акт сверки: ${sup.name}${sup.taxId ? ` (ИНН ${sup.taxId})` : ''} на ${fmtDateRu(rep.asOf)}\nДоговоров: ${rep.rows.length}\nОплачено: ${cur(paid)}\nОстаток долга: ${cur(debt)}`);
  }

  private async postPaymentOrder(chatId: number, user: BotUser & { role: string }, st: ChatState, i: number) {
    const po = st.payorder!, t = st.payTargets?.[i];
    if (!t) return this.send(chatId, 'Вариант устарел — пришлите платёжку ещё раз.');
    const today = tashkentToday();
    const date = po.date && po.date <= today ? po.date : today;
    await this.setState(chatId, { step: 'idle' });
    const res = await this.payMatch.post(user, t, { amount: po.amount!, date, docNo: po.docNo, comment: `Платёжка${po.docNo ? ` № ${po.docNo}` : ''} из Telegram${po.purpose ? `: ${po.purpose}` : ''}`, key: `porder:${po.file.sha256}`, via: 'doc-bot', file: po.file });
    const what = `${fmtAmount(po.amount!)} ${t.currency} · ${t.supplier} · №${shownContractNo(t.contractNo) || '—'}`;
    return this.send(chatId, res.approved
      ? `✅ Оплата проведена и подтверждена: ${what}.${t.kind === 'request' ? ' Заявка закрыта.' : ''} Сумма уже в «Оплачено» (дашборд, договор, Google Таблица). Платёжка приложена к платежу.`
      : `⏳ Платёж создан: ${what}.${t.kind === 'request' ? ' Заявка закрыта.' : ''} Ждёт подтверждения в «Платежах» (${res.why}). Платёжка приложена к платежу.`);
  }

  private async onText(chatId: number, user: { id: string; email: string; name: string; permissions: readonly string[] }, text: string) {
    const st = await this.state(chatId);
    if (st.step === 'custom' && st.contractId) return this.createMemo(chatId, user, st, { custom: text });
    if (st.step === 'amend_amount' && st.contractId && !text.startsWith('/')) {
      const v = text.replace(/[\s\u00a0]/g, '').replace(',', '.');
      if (!/^\d{1,18}(\.\d{1,2})?$/.test(v) || Number(v) <= 0) return this.send(chatId, 'Напишите новую сумму договора числом, например 120000000 или 3740400,02.');
      return this.offerAmendment(chatId, user, { ...st, amendAmount: Number(v).toFixed(2) });
    }
    if (st.step === 'c_project' && st.extracted && !text.startsWith('/')) return this.askExecutor(chatId, user.id, st, text);
    if (st.step === 'c_exec' && st.extracted && !text.startsWith('/')) return this.createFromFile(chatId, user, st, st.pendingProject ?? null, text);
    // Срок оплаты: дата «25.12.2026» / «25.12» — в план; иначе это уже новый запрос (номер договора и т. п.)
    if ((st.step === 'plan' || st.step === 'plan_date') && st.planFor) {
      const d = parseDayRu(text);
      if (d) return this.planAt(chatId, user, st, weekOfDate(d, await this.bounds()));
      if (st.step === 'plan_date') return this.send(chatId, 'Напишите дату оплаты, например 25.12.2026, или нажмите «Не планировать».');
    }
    if (text === '/me') return this.askProfile(chatId, user.id, { step: 'idle' }, true);
    if (/^\/exec(?:@\w+)?$/i.test(text)) return this.askExecDefault(chatId, user.id);
    if (st.step === 'exec_set' && !text.startsWith('/')) return this.setExecDefault(chatId, user.id, text);
    if (st.step === 'p_name' || st.step === 'p_phone' || st.step === 'p_start') {
      if (text.startsWith('/')) { await this.setState(chatId, { step: 'idle' }); return this.send(chatId, HELP); }
      return this.onProfileAnswer(chatId, user, st, text);
    }
    if (text.startsWith('/')) return this.send(chatId, HELP);
    // После «/find» без слов — следующее сообщение и есть запрос
    if (st.step === 'find') { await this.setState(chatId, { step: 'idle', appendTo: st.appendTo ?? null, appendNumber: st.appendNumber ?? null }); return this.command(chatId, user, 'find', text); }
    // Без цифр — это не номер договора, а название/товар: сразу ищем («Sharif», «Шариф стил», «Ырфкша»)
    if (!/\d/.test(text) && text.trim().length >= 2 && user.permissions.includes('contracts.view')) {
      const found = await this.memos.botSearch(text, user);
      if (found.length) return this.showFound(chatId, text.trim(), found);
    }
    // Иначе — номер договора (данные из ранее присланного файла сохраняются для выбора поставщика и графика)
    const keep = st.step === 'notfound' || st.step === 'pick';
    return this.lookup(chatId, user, text, { step: 'idle', extracted: keep ? st.extracted : null, method: st.method, file: keep ? st.file : null, appendTo: st.appendTo ?? null, appendNumber: st.appendNumber ?? null, manual: keep && !!st.extracted }, true);
  }

  private async lookup(chatId: number, user: { id: string; email: string; name: string; permissions: readonly string[] }, number: string, base: ChatState, typed = false) {
    const ex = base.extracted;
    const r = await this.memos.matchFileFor({ number, inn: ex?.supplierInn, inns: ex?.supplierInns, supplierName: ex?.supplierName, specNo: ex?.specNo, specDate: ex?.specDate, date: ex?.contractDate }, user);
    const hits = r.hits;
    // Такой договор в реестре есть, но заведён другим сотрудником: не показываем его и не предлагаем завести дубль
    if (!hits.length && r.hidden) {
      await this.setState(chatId, { step: 'idle' });
      return this.send(chatId, `Договор «${number}» уже есть в реестре и закреплён за другим сотрудником. Обратитесь к администратору.`);
    }
    if (hits.length === 1 && hits[0]!.sure) {
      if (ex?.amendmentNo) return this.offerAmendment(chatId, user, { ...base, contractId: hits[0]!.id });
      return this.choose(chatId, { ...base, contractId: hits[0]!.id, remembered: r.remembered }, user.id);
    }
    const may = user.permissions.includes('contracts.manage');
    const missing = ex ? [!ex.supplierName && 'поставщик', !ex.amount && 'сумма', !ex.currency && 'валюта'].filter(Boolean) as string[] : [];
    const canCreate = may && !!ex && !missing.length;
    const why = ex && may && missing.length ? `Создать из файла нельзя: в файле не найдено — ${missing.join(', ')}.`
      : ex && !may ? 'Новый договор в реестр добавляет сотрудник с правом вести договоры.' : '';
    const pickButtons = (prefix: string): Button[][] => hits.map((h, i) => [{ text: `${prefix}${shownContractNo(h.number).replace(/\s+/g, ' ').slice(0, 25)} · ${h.supplier.name.slice(0, 30)} · ${fmtAmount(h.amount.toString())} ${h.currency}`, callback_data: `pick:${i}` }]);
    const exd = ex?.contractDate ?? null;
    // Номер совпал, а поставщик в файле другой — это другой (новый) договор: у разных поставщиков номера повторяются.
    // Чужие договоры не предлагаем; список показываем, только если пользователь сам написал номер (значит, ищет именно его).
    const other = hits.length > 0 && hits.every((h) => !h.sure);
    const newLikely = other && !!ex?.supplierName && !base.manual;
    if (hits.length && !newLikely) {
      await this.setState(chatId, { ...base, step: 'pick', candidates: hits.map((h) => h.id) });
      const head = other
        ? `В реестре договор «${number}» есть только у другого поставщика${ex?.supplierName ? ` (в файле — ${ex.supplierName})` : ''}. Если это он — выберите; если нет — нажмите «Отмена».`
        : `Нашлось несколько договоров «${number}». Выберите:`;
      return this.send(chatId, head, [...pickButtons(''), [{ text: '✖ Отмена', callback_data: 'cancel' }]]);
    }
    const title = `№${number}${exd ? ` от ${fmtDateRu(exd)}` : ''}`;
    const offer = (what: string) => (canCreate ? `Создать ${what} по данным файла: ${ex!.supplierName}, ${fmtAmount(ex!.amount!)} ${ex!.currency}?` : why);
    if (newLikely) {
      await this.setState(chatId, { ...base, step: 'notfound', extracted: { ...ex!, contractNumber: ex!.contractNumber ?? number } });
      return this.send(chatId, [
        `Договора ${title} с ${ex!.supplierName} в реестре нет — это новый договор (номер «${number}» в реестре есть только у других поставщиков).`,
        offer('его'),
        canCreate ? 'Если он уже есть в таблице под другим номером — просто напишите этот номер.' : '',
      ].filter(Boolean).join('\n'), canCreate ? [[{ text: '➕ Создать договор из файла', callback_data: 'newc' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]] : undefined);
    }
    await this.setState(chatId, { ...base, step: 'notfound', supplierHint: r.newSpec?.supplierId ?? null, extracted: ex ? { ...ex, contractNumber: ex.contractNumber ?? number } : null });
    if (r.newSpec && ex?.specNo) {
      const sp = r.newSpec.specs;
      const have = sp.length > 3 ? `№${sp[0]}–№${sp.at(-1)}` : sp.map((x) => `№${x}`).join(', ');
      return this.send(chatId, [
        `Спецификации №${ex.specNo}${ex.specDate ? ` от ${fmtDateRu(ex.specDate)}` : ''} к договору ${title} ещё нет в реестре (есть спецификации ${have}) — похоже, это новая спецификация.`,
        offer('её'),
      ].filter(Boolean).join('\n'), canCreate ? [[{ text: '➕ Создать спецификацию из файла', callback_data: 'newc' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]] : undefined);
    }
    if (ex?.amendmentNo) {
      return this.send(chatId, `Это доп. соглашение №${ex.amendmentNo} к договору ${title}, но такого договора в реестре не нашлось. Напишите номер договора так, как он записан в таблице, — соглашение добавится к нему.`);
    }
    // Новый договор из файла — сразу предлагаем создать (одна кнопка), а не просим номер
    if (canCreate) {
      return this.send(chatId, [
        `Договора ${title} ещё нет в реестре — похоже, это новый договор.`,
        offer('его'),
        'Если он уже есть в таблице под другим номером — просто напишите этот номер.',
      ].join('\n'), [[{ text: '➕ Создать договор из файла', callback_data: 'newc' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]]);
    }
    // Написали сами и это не номер договора — может, название или товар: показываем найденное
    if (typed && user.permissions.includes('contracts.view')) {
      const found = await this.memos.botSearch(number, user);
      if (found.length) return this.showFound(chatId, number.trim(), found);
    }
    return this.send(chatId, `Договор «${number}» не найден в реестре. Если он записан под другим номером — напишите номер так, как он в таблице.${why ? `\n${why}` : ''}`);
  }

  /** Создание договора из файла (после вопроса про «№ Заказа/Проект»). */
  /** Перед созданием договора — «Исполнитель» (ответственный; колонка «Исполнитель» в Google Таблице). */
  private async askExecutor(chatId: number, userId: string, st: ChatState, project: string | null) {
    const ch = await this.memos.executorChoices(userId);
    // Один раз спросили — дальше не спрашиваем: ставим запомненного (сменить — /exec)
    if (ch.remembered) {
      const user = await this.auth.userWithPermissions(userId);
      if (user) return this.createFromFile(chatId, user, { ...st, execAuto: true }, project, ch.remembered);
    }
    await this.setState(chatId, { ...st, step: 'c_exec', pendingProject: project?.trim().slice(0, 300) || null, execList: ch.list });
    const buttons: Button[][] = ch.list.map((n, i) => [{ text: `${n === ch.suggested ? '✅ ' : ''}${n.slice(0, 40)}`, callback_data: `exe:${i}` }]);
    buttons.push([{ text: 'Пропустить', callback_data: 'nexe' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]);
    return this.send(chatId, `Кто «Исполнитель» (ответственный) по ${st.extracted?.specNo ? `спецификации №${st.extracted.specNo}` : `договору №${st.extracted?.contractNumber ?? ''}`}? Выберите или напишите имя${ch.suggested ? ` (в прошлый раз: ${ch.suggested})` : ''}.`, buttons);
  }

  /** Создание договора из файла (после вопросов про «№ Заказа/Проект» и «Исполнителя»). */
  private async createFromFile(chatId: number, user: { id: string; email: string; permissions: readonly string[] }, st: ChatState, project: string | null, executor: string | null) {
    if (!user.permissions.includes('contracts.manage')) return this.send(chatId, 'Нет права создавать договоры.');
    const orderNo = project?.trim().slice(0, 300) || null;
    const exec = executor?.trim().slice(0, 100) || null;
    // Тот же файл уже прикреплён к договору — не заводим дубль молча
    if (!st.forceCreate) {
      const dup = await this.memos.findDuplicate(st.extracted!, st.file?.sha256, user as never);
      if (dup?.reason === 'file') {
        await this.setState(chatId, { ...st, step: 'c_exec', dup: { id: dup.id, number: dup.number, visible: dup.visible, project: orderNo, executor: exec } });
        return this.send(chatId, `⚠ Этот же файл уже загружен${dup.visible ? ` — договор №${shownContractNo(dup.number) || '—'} (${dup.supplier})` : ' к договору другого сотрудника'}. Создать ещё один договор?`,
          [...(dup.visible ? [[{ text: `📄 Это он — работать с №${shownContractNo(dup.number).slice(0, 25) || '—'}`, callback_data: 'dup:use' }]] : []), [{ text: '➕ Всё равно создать новый', callback_data: 'dup:new' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]]);
      }
    }
    if (exec) await this.memos.rememberExecutor(user.id, exec);
    const c = await this.memos.createContractFromExtract({ ...st.extracted!, orderNo }, user.id, user.email, st.supplierHint, exec);
    await this.send(chatId, `${st.extracted!.specNo ? '' : 'Договор №'}${shownContractNo(c.number)} — создан в реестре${orderNo ? `, заказ/проект: ${orderNo}` : ''}${exec ? `, исполнитель: ${exec}${st.execAuto ? ' (как в прошлый раз; сменить — /exec)' : ' (запомнил — дальше спрашивать не буду; сменить — /exec)'}` : ''}. Он появится и в Google Таблице — новой строкой после последнего договора.`);
    return this.choose(chatId, { ...st, step: 'idle', contractId: c.id, supplierHint: null, pendingProject: null, execList: undefined, execAuto: undefined }, user.id);
  }

  /** /exec — сменить запомненного «Исполнителя». */
  private async askExecDefault(chatId: number, userId: string) {
    const ch = await this.memos.executorChoices(userId);
    await this.setState(chatId, { step: 'exec_set', execList: ch.list });
    const buttons: Button[][] = ch.list.map((n, i) => [{ text: `${n === ch.remembered ? '✅ ' : ''}${n.slice(0, 40)}`, callback_data: `exs:${i}` }]);
    buttons.push([{ text: '✖ Отмена', callback_data: 'cancel' }]);
    return this.send(chatId, `Кого ставить «Исполнителем» в новые договоры? Выберите или напишите имя.${ch.remembered ? ` Сейчас: ${ch.remembered}.` : ''}`, buttons);
  }

  private async setExecDefault(chatId: number, userId: string, name: string) {
    const n = name.trim().slice(0, 100);
    if (!n) return this.send(chatId, 'Напишите имя.');
    await this.memos.rememberExecutor(userId, n);
    await this.setState(chatId, { step: 'idle' });
    return this.send(chatId, `Запомнил: «Исполнитель» в новых договорах — ${n}.`);
  }

  private async bounds(): Promise<WeekBounds> {
    const raw = (await this.prisma.appSetting.findUnique({ where: { key: 'weekBounds' } }))?.value as WeekBounds | undefined;
    return raw && !validateBounds(raw) ? raw : DEFAULT_WEEK_BOUNDS;
  }

  /** Записывает срок оплаты в план (неделя месяца) — в Google Таблице это колонка недели. */
  private async planAt(chatId: number, user: { id: string; email: string; permissions: readonly string[] }, st: ChatState, w: { year: number; month: number; week: number }) {
    if (!user.permissions.includes('plans.manage')) return this.send(chatId, 'У вашей роли нет права планировать платежи.');
    const f = st.planFor!;
    await this.memos.planPayment(f.contractId, w, f.amount, `Служебная записка ${f.memoNumber}`, user.id, user.email);
    await this.setState(chatId, { step: 'idle', appendTo: st.appendTo ?? null, appendNumber: st.appendNumber ?? null });
    return this.send(chatId, `📅 Оплата запланирована: ${weekLabel(w, await this.bounds())} — ${fmtAmount(f.amount)} ${f.currency}.\nВ календаре платежей и в Google Таблице — в колонке этой недели.`);
  }

  /** Карточка договора с расчётом и вариантами суммы. */
  /** Доп. соглашение к найденному договору: показать «было → станет» и предложить изменить сумму (сразу) или только прикрепить файл. */
  private async offerAmendment(chatId: number, user: { id: string; email: string; name: string; permissions: readonly string[] }, st: ChatState) {
    const c = await this.prisma.contract.findUniqueOrThrow({ where: { id: st.contractId! }, include: { supplier: { select: { name: true } } } });
    const ex = st.extracted!;
    const next = st.amendAmount ?? ex.amount ?? (ex.amountDelta ? c.amount.plus(ex.amountDelta).toFixed(2) : null);
    const may = user.permissions.includes('contracts.manage');
    const head = `📑 Доп. соглашение №${ex.amendmentNo}${ex.amendmentDate ? ` от ${fmtDateRu(ex.amendmentDate)}` : ''} к ${contractTitle(c.number, c.contractDate)}\nПоставщик: ${c.supplier.name}`;
    if (!next) {
      await this.setState(chatId, { ...st, step: may ? 'amend_amount' : 'amend' });
      return this.send(chatId, `${head}\nСумма сейчас: ${fmtAmount(c.amount.toFixed(2))} ${c.currency}. Новую сумму в файле найти не удалось.${may ? '\nНапишите новую сумму договора числом.' : ''}`,
        [[{ text: '📎 Только прикрепить файл', callback_data: 'amd:file' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]]);
    }
    const diff = new Prisma.Decimal(next).minus(c.amount);
    const paid = await this.amendments.paidOf(c.id);
    const over = paid.gt(next) ? paid.minus(next) : null;
    await this.setState(chatId, { ...st, step: 'amend', amendAmount: next });
    const lines = [
      head,
      `Сумма: ${fmtAmount(c.amount.toFixed(2))} → ${fmtAmount(next)} ${c.currency}${diff.isZero() ? ' (не меняется)' : ` (${diff.gt(0) ? '+' : '−'}${fmtAmount(diff.abs().toFixed(2))})`}`,
      over ? `⚠ Оплачено уже ${fmtAmount(paid.toFixed(2))} — после соглашения будет переплата ${fmtAmount(over.toFixed(2))} ${c.currency}.` : null,
      ex.paymentTerms.length ? `Новый график оплаты: ${ex.paymentTerms.map((t) => `${fmtPercent(t.percent)} %${t.label ? ` ${t.label}` : ''}`).join(' → ')}` : null,
      may ? 'Изменить сумму договора? Долг, статус оплаты и Google Таблица обновятся сразу.' : 'Изменить сумму может сотрудник с правом вести договоры — файл можно прикрепить.',
    ].filter(Boolean);
    const buttons: Button[][] = [
      ...(may ? [[{ text: `✅ Изменить сумму на ${fmtAmount(next)}`, callback_data: 'amd:yes' }], [{ text: '✏️ Другая сумма', callback_data: 'amd:edit' }]] : []),
      [{ text: '📎 Только прикрепить файл', callback_data: 'amd:file' }], [{ text: '✖ Отмена', callback_data: 'cancel' }],
    ];
    return this.send(chatId, lines.join('\n'), buttons);
  }

  private async applyAmendment(chatId: number, user: { id: string; email: string; name: string; permissions: readonly string[] }, st: ChatState, what: 'yes' | 'file' | 'edit') {
    const may = user.permissions.includes('contracts.manage');
    if (what === 'edit') {
      if (!may) return this.send(chatId, 'Нет права менять сумму договора.');
      await this.setState(chatId, { ...st, step: 'amend_amount' });
      return this.send(chatId, 'Напишите новую сумму договора числом, например 120000000 или 3740400,02.');
    }
    const ex = st.extracted!;
    const c = await this.prisma.contract.findUniqueOrThrow({ where: { id: st.contractId! } });
    if (what === 'yes' && (!may || !st.amendAmount)) return this.send(chatId, 'Нет права менять сумму договора.');
    let documentId = st.documentId ?? null;
    if (st.file && !documentId) documentId = (await this.memos.attachDocument(c.id, st.file, { ...ex, paymentTerms: [] }, user.id, user.email, 'doc-bot')).id;
    await this.setState(chatId, { step: 'idle' });
    const link = this.memos.appUrl(`/contracts/${c.id}`);
    if (what === 'file') return this.send(chatId, [`📎 Файл доп. соглашения прикреплён к ${contractTitle(c.number, c.contractDate)} (в «Документах»). Сумма договора не менялась.`, link ? `🔗 ${link}` : null].filter(Boolean).join('\n'));
    try {
      const a = await this.amendments.add(c.id, { number: ex.amendmentNo, date: ex.amendmentDate, amount: st.amendAmount, documentId, paymentTerms: ex.paymentTerms.length ? ex.paymentTerms : null, confirmOverpaid: true }, user, null, 'doc-bot');
      return this.send(chatId, [
        `✅ Сумма ${contractTitle(c.number, c.contractDate)} изменена: ${fmtAmount(a.amountBefore)} → ${fmtAmount(a.amountAfter)} ${a.currency}.`,
        a.overpaid ? `⚠ Переплата: ${fmtAmount(a.overpaid)} ${a.currency}.` : null,
        '📎 Файл соглашения — в «Документах» договора. Долг, статус оплаты и Google Таблица обновятся сами.',
        link ? `🔗 ${link}` : null,
      ].filter(Boolean).join('\n'));
    } catch (e) {
      return this.send(chatId, `Не удалось изменить сумму: ${(e as Error).message}. Файл прикреплён к договору.`);
    }
  }

  private async choose(chatId: number, st: ChatState, userId: string) {
    const s = await this.memos.contractState(st.contractId!);
    const c = s.contract, g = s.suggestion;
    // Документ — к договору; график — в договор, если его там ещё нет
    let documentId = st.documentId ?? null;
    if (st.file && !documentId) {
      const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
      documentId = (await this.memos.attachDocument(c.id, st.file, st.extracted ?? null, userId, u?.email ?? '', 'doc-bot')).id;
    }
    if (st.extracted?.paymentTerms?.length) { await this.memos.rememberTerms(c.id, st.extracted.paymentTerms); }
    // Самообучение: ИНН и название поставщика из файла, а выбор вручную — «этот файл = этот договор»
    const learned = st.extracted && st.file ? await this.memos.learn(c.id, st.extracted, userId, (await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } }))?.email ?? '', !!st.manual) : [];
    if (!c.supplier.taxId && st.file) {
      const t = (await this.prisma.supplier.findUnique({ where: { id: c.supplier.id }, select: { taxId: true } }))?.taxId;
      if (t) { c.supplier.taxId = t; if (!learned.some((l) => l.startsWith('ИНН'))) learned.unshift(`ИНН ${t} — поставщику ${c.supplier.name}`); }
    }
    const fresh = st.extracted?.paymentTerms?.length && !g.terms.length ? await this.memos.contractState(c.id) : s;
    const gg = fresh.suggestion;
    const warn: string[] = [];
    if (st.extracted?.amount && !c.amount.equals(st.extracted.amount)) warn.push(`⚠ В файле сумма ${fmtAmount(st.extracted.amount)}, в реестре ${fmtAmount(c.amount.toString())} — проверьте.`);
    if (st.extracted?.currency && st.extracted.currency !== c.currency) warn.push(`⚠ В файле валюта ${st.extracted.currency}, в реестре ${c.currency}.`);
    const lines = [
      st.appendTo ? `➕ Добавляется в записку ${st.appendNumber ?? ''}`.trim() : null,
      st.remembered ? '🧠 Узнал договор по прошлому выбору.' : null,
      learned.length ? `🧠 Запомнил: ${learned.join('; ')}.` : null,
      `📄 ${contractTitle(c.number, c.contractDate)}`,
      `Поставщик: ${c.supplier.name}${c.supplier.taxId ? `, ИНН ${c.supplier.taxId}` : ''}`,
      c.project ? `Заказ/проект: ${c.project}` : null,
      `Сумма договора: ${fmtAmount(gg.amount)} ${c.currency}`,
      `Оплачено: ${fmtAmount(gg.paid)} (оплат: ${gg.paidCount})`,
      dec0(fresh.pending) ? null : `Уже в заявках (не оплачено): ${fmtAmount(fresh.pending)}`,
      `Остаток к оплате: ${fmtAmount(gg.remaining)} ${c.currency}`,
      gg.terms.length ? `График: ${gg.terms.map((t) => `${fmtPercent(t.percent)} %${t.label ? ` ${t.label}` : ''}`).join(' → ')}` : null,
      ...warn, '', `💡 ${gg.reason}`,
    ].filter((x) => x !== null) as string[];
    await this.setState(chatId, { ...st, step: 'choose', documentId, file: null, manual: false, remembered: false });
    if (!gg.options.length) return this.send(chatId, lines.join('\n'));
    const buttons: Button[][] = gg.options.map((o) => [{ text: `${o.recommended ? '✅ ' : ''}${fmtPercent(o.percent)} % — ${fmtAmount(o.amount)} ${c.currency}`, callback_data: `opt:${o.key}` }]);
    buttons.push([{ text: '✏️ Другой процент или сумма', callback_data: 'custom' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]);
    return this.send(chatId, `${lines.join('\n')}\n\nСколько оплачиваем?`, buttons);
  }

  private async onButton(chatId: number, user: { id: string; email: string; name: string; permissions: readonly string[] }, data: string) {
    const st = await this.state(chatId);
    if (data.startsWith('dlv:')) return this.markDelivered(chatId, user, data.slice(4));
    if (data === 'dup:new' && st.dup && st.extracted) return this.createFromFile(chatId, user, { ...st, forceCreate: true, dup: null }, st.dup.project, st.dup.executor);
    if (data === 'dup:use' && st.dup?.visible) return this.choose(chatId, { ...st, step: 'idle', contractId: st.dup.id, dup: null }, user.id);
    if (data.startsWith('nkl:') && st.step === 'invoice_pick' && st.invoice) return this.markByInvoice(chatId, user, st, Number(data.slice(4)));
    if (data.startsWith('pot:') && st.step === 'payorder_pick' && st.payorder) return this.postPaymentOrder(chatId, user as BotUser & { role: string }, st, Number(data.slice(4)));
    if (data === 'cancel') { await this.setState(chatId, { step: 'idle' }); return this.send(chatId, 'Отменено. Пришлите другой договор, когда понадобится.'); }
    if (data.startsWith('pick:') && st.step === 'pick') {
      const id = st.candidates?.[Number(data.slice(5))];
      if (!id) return this.send(chatId, 'Список устарел — пришлите договор ещё раз.');
      if (st.extracted?.amendmentNo) return this.offerAmendment(chatId, user, { ...st, contractId: id, candidates: undefined, manual: true });
      return this.choose(chatId, { ...st, contractId: id, candidates: undefined, manual: true }, user.id);
    }
    if (data === 'newc' && (st.step === 'notfound' || st.step === 'pick') && st.extracted) {
      if (!user.permissions.includes('contracts.manage')) return this.send(chatId, 'Нет права создавать договоры.');
      if (st.extracted.amendmentNo) return this.send(chatId, 'Это доп. соглашение — оно добавляется к уже заведённому договору, а не создаётся новым. Напишите номер договора, к которому оно относится.');
      // Перед созданием — «№ Заказа/Проект» (в файле его обычно нет, а в реестре это отдельная колонка)
      if (st.extracted.orderNo) return this.askExecutor(chatId, user.id, st, st.extracted.orderNo);
      await this.setState(chatId, { ...st, step: 'c_project' });
      return this.send(chatId, `Какой «№ Заказа/Проект» указать для ${st.extracted.specNo ? `спецификации №${st.extracted.specNo} к договору` : 'договора'} №${st.extracted.contractNumber ?? ''}? Напишите номер заказа или проект (например: Завод учун или 10260274/6).`,
        [[{ text: 'Пропустить', callback_data: 'nproj' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]]);
    }
    if (data === 'nproj' && st.step === 'c_project' && st.extracted) return this.askExecutor(chatId, user.id, st, null);
    if (data.startsWith('amd:') && st.step === 'amend' && st.contractId) return this.applyAmendment(chatId, user, st, data.slice(4) as 'yes' | 'file' | 'edit');
    if (data.startsWith('exe:') && st.step === 'c_exec' && st.extracted) {
      const name = st.execList?.[Number(data.slice(4))];
      if (!name) return this.send(chatId, 'Список устарел — напишите имя исполнителя сообщением.');
      return this.createFromFile(chatId, user, st, st.pendingProject ?? null, name);
    }
    if (data.startsWith('exs:') && st.step === 'exec_set') {
      const n = st.execList?.[Number(data.slice(4))];
      if (n) return this.setExecDefault(chatId, user.id, n);
    }
    if (data === 'nexe' && st.step === 'c_exec' && st.extracted) return this.createFromFile(chatId, user, st, st.pendingProject ?? null, null);
    if (data.startsWith('plan:') && (st.step === 'plan' || st.step === 'plan_date') && st.planFor) {
      const k = data.slice(5);
      if (k === 'no') { await this.setState(chatId, { step: 'idle', appendTo: st.appendTo ?? null, appendNumber: st.appendNumber ?? null }); return this.send(chatId, 'Хорошо, срок оплаты не планирую. Его можно поставить позже в «Календаре платежей».'); }
      if (k === 'date') { await this.setState(chatId, { ...st, step: 'plan_date' }); return this.send(chatId, 'Напишите дату оплаты, например 25.12.2026.'); }
      const w = st.planWeeks?.[Number(k)];
      if (!w) return this.send(chatId, 'Эта кнопка уже не действует.');
      return this.planAt(chatId, user, st, w);
    }
    if (/^rem:(on|off|now)$/.test(data)) return this.remind(chatId, user, data.slice(4) as 'on' | 'off' | 'now');
    if (data.startsWith('memo:')) {
      const id = data.slice(5);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return;
      if (!(await this.prisma.contract.count({ where: { id, ...contractScope(user) } }))) return this.send(chatId, 'Договор не найден.');
      return this.choose(chatId, { step: 'idle', contractId: id }, user.id);
    }
    if (data.startsWith('add:')) {
      const memoId = data.slice(4);
      const m = /^[0-9a-f-]{36}$/i.test(memoId) ? await this.prisma.paymentMemo.findUnique({ where: { id: memoId }, select: { id: true, number: true, status: true, createdById: true, _count: { select: { lines: true } } } }) : null;
      if (!m || m.createdById !== user.id) return this.send(chatId, 'Записка не найдена.');
      if (m.status !== 'ACTIVE') return this.send(chatId, `Записка ${m.number} отменена — пришлите договор, будет новая записка.`);
      if (1 + m._count.lines >= MEMO_MAX_LINES) return this.send(chatId, `В записке ${m.number} уже ${MEMO_MAX_LINES} договоров — пришлите договор, будет новая записка.`);
      await this.setState(chatId, { step: 'idle', appendTo: m.id, appendNumber: m.number });
      return this.send(chatId, `Пришлите следующий договор (файл или номер) — он будет добавлен в записку ${m.number} отдельной строкой, со своей заявкой на оплату.\nПоставщик может быть другим. Передумали — /cancel.`);
    }
    if (data === 'custom' && st.contractId && (st.step === 'choose' || st.step === 'custom')) {
      await this.setState(chatId, { ...st, step: 'custom' });
      return this.send(chatId, 'Напишите процент от суммы договора (например «30%») или сумму (например «15 000 000»).');
    }
    if (data.startsWith('opt:') && st.contractId && st.step === 'choose') {
      const key = data.slice(4);
      if (key !== 'term' && key !== 'rest') return;
      return this.createMemo(chatId, user, st, { option: key });
    }
    return this.send(chatId, 'Эта кнопка уже не действует — пришлите договор ещё раз.');
  }

  // ───────── Команды: поиск, долг, неделя, мои записки ─────────

  private async command(chatId: number, user: BotUser, cmd: string, arg: string) {
    const deny = (perm: string) => !user.permissions.includes(perm);
    if (cmd === 'find') {
      if (deny('contracts.view')) return this.send(chatId, 'У вашей роли нет права смотреть договоры.');
      if (arg.length < 2) {
        const st = await this.state(chatId);
        await this.setState(chatId, { step: 'find', appendTo: st.appendTo ?? null, appendNumber: st.appendNumber ?? null });
        return this.send(chatId, 'Что найти? Напишите номер договора, поставщика, ИНН или товар — например: 1241Ш, Sharif, Шариф стил, арматура.');
      }
      const found = await this.memos.botSearch(arg, user);
      if (!found.length) return this.send(chatId, `По «${arg}» ничего не нашлось.`);
      return this.showFound(chatId, arg, found);
    }
    return this.commandRest(chatId, user, cmd, arg);
  }

  /** Результаты поиска: сначала договоры с долгом (внутри — лучшие совпадения), до 8 штук, кнопки «Записка». */
  private async showFound(chatId: number, arg: string, found: Awaited<ReturnType<MemosService['botSearch']>>) {
    const all = [...found].sort((a, b) => Number(Number(b.debt) > 0) - Number(Number(a.debt) > 0));
    const shown = all.slice(0, 8);
    const lines = [`🔎 «${arg}»: найдено ${all.length}${all.length > shown.length ? `, показаны ${shown.length} (сначала с долгом)` : ''}`];
    shown.forEach((c, i) => {
      lines.push('', `${i + 1}) №${shownContractNo(c.number) || '—'}${c.contractDate ? ` от ${fmtDateRu(c.contractDate.toISOString().slice(0, 10))}` : ''} · ${c.supplier.name}`);
      if (c.goods) lines.push(`   ${c.goods.slice(0, 80)}`);
      lines.push(`   Сумма ${fmtAmount(c.amount)} · оплачено ${fmtAmount(c.paid)} · ${Number(c.debt) > 0 ? `долг ${fmtAmount(c.debt)}` : 'оплачен полностью'} ${c.currency}`);
      const url = this.memos.appUrl(`/contracts/${c.id}`);
      if (url) lines.push(`   🔗 ${url}`);
    });
    const buttons: Button[][] = shown.filter((c) => Number(c.debt) > 0).map((c) => [{ text: `📝 Записка: №${shownContractNo(c.number).slice(0, 20)} · ${c.supplier.name.slice(0, 25)}`, callback_data: `memo:${c.id}` }]);
    return this.send(chatId, lines.join('\n'), buttons.length ? buttons : undefined);
  }

  private async commandRest(chatId: number, user: BotUser, cmd: string, arg: string) {
    const deny = (perm: string) => !user.permissions.includes(perm);
    if (cmd === 'debt') {
      if (deny('contracts.view')) return this.send(chatId, 'У вашей роли нет права смотреть договоры.');
      if (arg && arg.length < 2) return this.send(chatId, 'Напишите название поставщика: /debt Sharif');
      const list = (await this.memos.botSearch(arg || null, user)).filter((c) => Number(c.debt) > 0);
      if (!list.length) return this.send(chatId, arg ? `По «${arg}» долга нет (или поставщик не найден).` : 'Долгов нет.');
      const byCur = new Map<string, number>();
      for (const c of list) byCur.set(c.currency, (byCur.get(c.currency) ?? 0) + Number(c.debt));
      const sups = new Map<string, { name: string; n: number; cur: Map<string, number> }>();
      for (const c of list) {
        const s = sups.get(c.supplier.id) ?? { name: c.supplier.name, n: 0, cur: new Map() };
        s.n++; s.cur.set(c.currency, (s.cur.get(c.currency) ?? 0) + Number(c.debt)); sups.set(c.supplier.id, s);
      }
      const fmtCur = (m: Map<string, number>) => [...m].map(([k, v]) => `${fmtAmount(v.toFixed(2))} ${k}`).join(' + ');
      const top = [...sups.values()].sort((a, b) => b.n - a.n).slice(0, arg ? 10 : 0);
      const lines = [arg ? `💰 Долг по «${arg}»: ${fmtCur(byCur)}` : `💰 Общий долг: ${fmtCur(byCur)}`, `Договоров с долгом: ${list.length}${arg ? '' : `, поставщиков: ${sups.size}`}`];
      for (const s of top) lines.push('', `${s.name} — ${fmtCur(s.cur)} (договоров: ${s.n})`);
      if (arg) lines.push('', `Подробно по договорам: /find ${arg}`);
      return this.send(chatId, lines.join('\n'));
    }
    if (cmd === 'price') {
      if (deny('contracts.view')) return this.send(chatId, 'У вашей роли нет права смотреть договоры.');
      if (arg.length < 2) return this.send(chatId, 'Напишите товар: /price кабель');
      const groups = new Map<string, Awaited<ReturnType<typeof purchases>>>();
      for (const r of await purchases(this.prisma, user)) groups.set(r.nameKey, [...(groups.get(r.nameKey) ?? []), r]);
      const found = fuzzyFilter([...groups.values()].map(summarizePrices), arg, (i) => [i.name], { sort: true }).slice(0, 6);
      if (!found.length) return this.send(chatId, `🏷 По «${arg}» цен нет. Цены берутся из таблицы товаров в договорах (файл договора или «Товары» в карточке договора).`);
      const money = (v: string) => `${fmtAmount(v)}`;
      const lines = [`🏷 Цены: «${arg}»`];
      for (const i of found) {
        lines.push('', `${i.name}${i.unit ? ` (${i.unit})` : ''}`,
          `   последняя: ${money(i.last.price)} ${i.currency} — ${i.last.supplier}, ${fmtDateRu(i.last.date)}${i.change !== null ? ` (${i.change > 0 ? '▲ +' : i.change < 0 ? '▼ ' : ''}${i.change}% к прошлой)` : ''}`,
          ...(i.purchases > 1 ? [`   мин.: ${money(i.min.price)} — ${i.min.supplier}, ${fmtDateRu(i.min.date)} · макс.: ${money(i.max.price)} — ${i.max.supplier}`] : []),
          `   покупок: ${i.purchases}, поставщиков: ${i.suppliers}`);
      }
      const url = this.memos.appUrl(`/prices?q=${encodeURIComponent(arg)}`);
      if (url) lines.push('', `🔗 Подробно: ${url}`);
      return this.send(chatId, lines.join('\n'));
    }
    if (cmd === 'week') {
      if (deny('plans.view')) return this.send(chatId, 'У вашей роли нет права смотреть календарь платежей.');
      const raw = (await this.prisma.appSetting.findUnique({ where: { key: 'weekBounds' } }))?.value as WeekBounds | undefined;
      const b = raw && !validateBounds(raw) ? raw : DEFAULT_WEEK_BOUNDS;
      let w = weekOfDate(tashkentToday(), b);
      if (/^(next|след)/i.test(arg)) w = w.week < 4 ? { ...w, week: (w.week + 1) as Week } : w.month < 12 ? { year: w.year, month: w.month + 1, week: 1 } : { year: w.year + 1, month: 1, week: 1 };
      const r = weekRange(w.year, w.month, w.week, b);
      const head = `📅 W${w.week} ${MONTHS_GEN[w.month - 1]} ${w.year} (${r.from}–${r.to})`;
      const plans = await this.memos.botWeek(w.year, w.month, w.week, user);
      if (!plans.length) return this.send(chatId, `${head}: платежей по плану нет.`);
      const byCur = new Map<string, number>();
      for (const p of plans) byCur.set(p.currency, (byCur.get(p.currency) ?? 0) + Number(p.amount));
      const lines = [`${head}: платежей ${plans.length}`, `Итого: ${[...byCur].map(([k, v]) => `${fmtAmount(v.toFixed(2))} ${k}`).join(' + ')}`, ''];
      plans.slice(0, 25).forEach((p, i) => lines.push(`${i + 1}) ${p.supplier} · №${shownContractNo(p.number) || '—'} — ${fmtAmount(p.amount)} ${p.currency}${p.note ? ` (${p.note.slice(0, 40)})` : ''}`));
      if (plans.length > 25) lines.push(`… и ещё ${plans.length - 25} — в «Календаре платежей»`);
      const url = this.memos.appUrl('/calendar');
      if (url) lines.push('', `🔗 ${url}`);
      return this.send(chatId, lines.join('\n'));
    }
    // memos
    const ms = await this.memos.botMyMemos(user.id);
    if (!ms.length) return this.send(chatId, 'У вас ещё нет служебных записок. Пришлите договор — подготовлю первую.');
    const lines = ['🗂 Ваши последние записки:'];
    for (const m of ms) {
      lines.push('', `${m.status === 'CANCELLED' ? '✖' : m.requestStatus === 'PAID' || m.payState === 'PAID' ? '✅' : m.payState === 'PARTIAL' ? '🟡' : m.requestStatus === 'APPROVED' ? '☑️' : m.requestStatus === 'REJECTED' ? '❌' : '🕓'} ${m.number} от ${fmtDateRu(m.memoDate.toISOString().slice(0, 10))} — ${m.totals.map((t) => `${fmtAmount(t.amount)} ${t.currency}`).join(' + ')}`);
      lines.push(`   ${m.supplier} · №${shownContractNo(m.contractNo) || '—'}${m.lines > 1 ? ` и ещё договоров: ${m.lines - 1}` : ''}`);
      lines.push(`   ${m.status === 'ACTIVE' ? `заявка: ${REQ_STATUS[m.requestStatus ?? ''] ?? '—'}` : MEMO_STATUS[m.status] ?? m.status} · 🖨 ${m.url}`);
      // сколько уже оплачено — видно сразу, даже если финансист ещё не отметил заявку
      const cur = (l: { currency: string; amount: string }[]) => l.map((t) => `${fmtAmount(t.amount)} ${t.currency}`).join(' + ');
      if (m.status === 'ACTIVE' && m.payState === 'PAID' && m.requestStatus !== 'PAID') lines.push('   💸 оплачено полностью');
      else if (m.status === 'ACTIVE' && m.payState === 'PARTIAL') lines.push(`   💸 оплачено частично: ${cur(m.paid)} из ${cur(m.totals)}`);
    }
    return this.send(chatId, lines.join('\n'));
  }

  // ───────── Данные сотрудника: спрашиваются один раз, перед первой запиской ─────────

  private async askProfile(chatId: number, userId: string, st: ChatState, all = false) {
    const p = await this.memos.memoProfile(userId);
    const step: ChatState['step'] | null = all || !p.name ? 'p_name' : !p.phone ? 'p_phone' : !p.next ? 'p_start' : null;
    if (!step) return null;
    await this.setState(chatId, { ...st, step });
    const intro = all ? `Сейчас: ${p.name ?? '—'}, ${p.phone ?? '—'}, следующая записка ${p.nextNumber ?? '—'}.\n` : '';
    return this.send(chatId, intro + this.profileQuestion(step, p.suggestName));
  }

  private profileQuestion(step: ChatState['step'], suggest: string) {
    if (step === 'p_name') return `Как вас указать в поле «Ответственный»? Напишите ФИО (например: ${suggest || 'Адилов Юсуф'}).`;
    if (step === 'p_phone') return 'Ваш рабочий телефон? (например: +998 90 123 45 67)';
    return 'С какого номера продолжить ваши служебные записки? Напишите номер полностью, например: CO-3081.\nДальше номера пойдут по порядку: CO-3082, CO-3083…';
  }

  private async onProfileAnswer(chatId: number, user: { id: string; email: string; name: string }, st: ChatState, text: string) {
    const field = st.step === 'p_name' ? { name: text } : st.step === 'p_phone' ? { phone: text } : { start: text };
    try { await this.memos.setMemoProfile(user.id, field, user.email); } catch (e) {
      if (e instanceof BadRequestException) return this.send(chatId, `⚠ ${(e.getResponse() as { message?: string }).message ?? e.message}`);
      throw e;
    }
    const p = await this.memos.memoProfile(user.id);
    // При /me проходим все вопросы по порядку; иначе — только недостающие
    const nextAll = st.pendingChoice === undefined || st.pendingChoice === null ? (st.step === 'p_name' ? 'p_phone' : st.step === 'p_phone' ? 'p_start' : null) : null;
    const next = nextAll ?? (!p.name ? 'p_name' : !p.phone ? 'p_phone' : !p.next ? 'p_start' : null);
    if (next) { await this.setState(chatId, { ...st, step: next }); return this.send(chatId, this.profileQuestion(next, p.suggestName)); }
    await this.send(chatId, `Сохранено: ${p.name}, ${p.phone}. Следующая записка — ${p.nextNumber}.`);
    if (st.pendingChoice && st.contractId) return this.createMemo(chatId, user, { ...st, step: 'choose', pendingChoice: null }, st.pendingChoice);
    return this.setState(chatId, { step: 'idle' });
  }

  private async createMemo(chatId: number, user: { id: string; email: string; name: string }, st: ChatState, choice: MemoChoice) {
    if (!(await this.memos.memoProfile(user.id)).complete) {
      // Свою сумму проверяем сразу, чтобы не спрашивать данные зря
      if ('custom' in choice) {
        try { this.memos.resolveChoice(await this.memos.contractState(st.contractId!), choice); } catch (e) {
          if (e instanceof BadRequestException) return this.send(chatId, `⚠ ${(e.getResponse() as { message?: string }).message ?? e.message}\nПопробуйте ещё раз или нажмите /cancel.`);
          throw e;
        }
      }
      await this.send(chatId, 'Перед первой запиской — пара вопросов (один раз).');
      return this.askProfile(chatId, user.id, { ...st, pendingChoice: choice });
    }
    let memo;
    try {
      memo = await this.memos.create({ contractId: st.contractId!, choice, userId: user.id, userName: user.name, userEmail: user.email, source: 'BOT', documentId: st.documentId, extracted: st.extracted ?? null, appendTo: st.appendTo ?? null });
    } catch (e) {
      // Ошибка ввода своей суммы — остаёмся в режиме ввода
      if (e instanceof BadRequestException && 'custom' in choice) return this.send(chatId, `⚠ ${(e.getResponse() as { message?: string }).message ?? e.message}\nПопробуйте ещё раз или нажмите /cancel.`);
      throw e;
    }
    await this.setState(chatId, { step: 'idle' });
    if (!memo.addedLine) void this.approval().start(memo.id);   // согласующим — в Telegram (в фоне)
    const d = await this.memos.details(memo.id);
    const { buf, filename } = await this.memos.pdf(memo.id);
    const total = d.totals.map((t) => `${fmtAmount(t.amount)} ${t.currency}`).join(' + ');
    await this.sendPdf(chatId, buf, filename, `Служебная записка ${memo.number}${d.rows.length > 1 ? ` (договоров: ${d.rows.length})` : ''}: ${total}`);
    const buttons: Button[][] = d.rows.length < MEMO_MAX_LINES ? [[{ text: `➕ Добавить ещё договор в ${memo.number}`, callback_data: `add:${memo.id}` }]] : [];
    let text = memoReport(d, memo.addedLine, this.memos.publicUrl(memo.viewToken));
    // Срок оплаты: неделя попадёт в календарь платежей и в колонку недели Google Таблицы
    const line = d.rows.find((r) => r.position === (memo.addedLine ?? 1)) ?? d.rows[0];
    if (line && (user as { permissions?: readonly string[] }).permissions?.includes('plans.manage')) {
      const b = await this.bounds();
      const w0 = weekOfDate(tashkentToday(), b), w1 = nextWeek(w0), w2 = nextWeek(w1);
      const weeks = [w0, w1, w2];
      await this.setState(chatId, { step: 'plan', planFor: { contractId: line.contractId, amount: line.amount, currency: line.currency, memoNumber: memo.number }, planWeeks: weeks, appendTo: null, appendNumber: null });
      text += `\n\n📅 Когда должна пройти оплата ${fmtAmount(line.amount)} ${line.currency}? Неделя попадёт в календарь платежей и в Google Таблицу. Можно написать дату, например 25.12.2026.`;
      buttons.push(...[['Эта неделя', w0], ['Следующая неделя', w1], ['Через неделю', w2]].map(([t, w], i) => [{ text: `${t as string}: ${weekLabel(w as { year: number; month: number; week: Week }, b)}`, callback_data: `plan:${i}` }]),
        [{ text: '📆 Другая дата', callback_data: 'plan:date' }, { text: 'Не планировать', callback_data: 'plan:no' }]);
    }
    return this.send(chatId, text, buttons.length ? buttons : undefined);
  }
}

type MemoDetails = Awaited<ReturnType<MemosService['details']>>;
const REQ_STATUS: Record<string, string> = { REQUESTED: 'ждёт согласования', APPROVED: 'согласована', REJECTED: 'отклонена', PAID: 'оплачена', CANCELLED: 'отменена' };

/** Подробный ответ после записки: по каждому договору — сумма, остаток, файл (NAS и Google Drive), строка в Google Таблице, ссылки. */
export function memoReport(d: MemoDetails, addedLine: number | null, printUrl: string): string {
  const m = d.memo;
  const out: string[] = [];
  if (addedLine) out.push(`➕ В записку ${m.number} добавлен договор (строка ${addedLine}). Записка перевыпущена — распечатайте новый PDF.`);
  else out.push(`✅ Служебная записка ${m.number} от ${fmtDateRu(m.memoDate.toISOString().slice(0, 10))} готова, заявка на оплату создана (ждёт согласования).`);
  for (const r of d.rows) {
    out.push('');
    out.push(`${d.rows.length > 1 ? `${r.position}) ` : ''}📄 Договор №${r.number || '—'}${r.contractDate ? ` от ${fmtDateRu(r.contractDate)}` : ''}`);
    out.push(`Поставщик: ${r.supplier}${r.inn ? `, ИНН/СТИР ${r.inn}` : ''}`);
    out.push(`К оплате: ${fmtAmount(r.amount)} ${r.currency} — ${r.note}`);
    out.push(`Останется после оплаты: ${fmtAmount(r.remaining)} ${r.currency}`);
    if (r.requestStatus && d.rows.length > 1) out.push(`Заявка: ${REQ_STATUS[r.requestStatus] ?? r.requestStatus}`);
    if (r.file) {
      out.push(`📎 Файл «${r.file.filename}» — в «Документах» договора на сервере (файлов у договора: ${r.documents})`);
      out.push(r.file.driveUrl ? `☁ Копия в Google Drive: ${r.file.driveUrl}` : d.driveOn ? '☁ Копия в Google Drive отправляется — ссылка будет в «Документах» договора' : '☁ Google Drive не подключён — файл хранится только на сервере');
    } else out.push(`📎 Файлов у договора: ${r.documents}${r.documents ? '' : ' — пришлите договор файлом, он прикрепится сам'}`);
    if (r.sheet) out.push(`📊 Google Таблица, лист «${r.sheet.sheet}», строка ${r.sheet.row}: ${r.sheet.url}`);
    else out.push(r.sheetPending ? '📊 Договор будет добавлен строкой в Google Таблицу автоматически (в течение пары минут)' : '📊 Договора нет в Google Таблице — добавьте строку с этим номером, приложение свяжет её с договором само');
    if (r.contractUrl) out.push(`🔗 Договор в приложении: ${r.contractUrl}`);
  }
  out.push('');
  for (const t of d.totals) out.push(`${d.rows.length > 1 ? 'Итого' : 'Сумма'}: ${fmtAmount(t.amount)} ${t.currency}\nПрописью: ${t.words}`);
  out.push(`🖨 Посмотреть и распечатать: ${printUrl}`);
  return out.join('\n');
}

const dec0 = (s: string) => Number(s) === 0;

/** Следующая неделя месяца (после W4 — W1 следующего месяца). */
export function nextWeek(w: { year: number; month: number; week: Week }): { year: number; month: number; week: Week } {
  return w.week < 4 ? { ...w, week: (w.week + 1) as Week } : w.month < 12 ? { year: w.year, month: w.month + 1, week: 1 } : { year: w.year + 1, month: 1, week: 1 };
}
/** «W2 декабря (08.12–14.12)». */
export function weekLabel(w: { year: number; month: number; week: number }, b: WeekBounds): string {
  const r = weekRange(w.year, w.month, w.week as Week, b);
  const mm = String(w.month).padStart(2, '0'), dd = (n: number) => String(n).padStart(2, '0');
  return `W${w.week} ${MONTHS_GEN[w.month - 1]} (${dd(r.from)}.${mm}–${dd(r.to)}.${mm})`;
}
/** «25.12.2026», «25.12.26», «25.12» (текущий год, а если дата уже прошла — следующий) → YYYY-MM-DD. */
export function parseDayRu(text: string, today = tashkentToday()): string | null {
  const m = /^\s*(\d{1,2})[./,-](\d{1,2})(?:[./,-](\d{2}|\d{4}))?\s*(?:г\.?|года)?\s*$/.exec(text);
  if (!m) return null;
  const d = Number(m[1]), mo = Number(m[2]);
  if (d < 1 || d > 31 || mo < 1 || mo > 12) return null;
  let y = m[3] ? Number(m[3].length === 2 ? `20${m[3]}` : m[3]) : Number(today.slice(0, 4));
  const iso = (yy: number) => `${yy}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (!m[3] && iso(y) < today) y++;
  const dt = new Date(`${iso(y)}T00:00:00Z`);
  return dt.getUTCDate() === d ? iso(y) : null;
}
