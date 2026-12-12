import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { storeBuffer } from '../common/documents';
import { loadConfig, type Config } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { extractContract, type Extracted, type FileKind } from './contract-extract';
import { fmtAmount, fmtDateRu, fmtPercent, normContractNo, shownContractNo } from './memo-format';
import { MemosService, type MemoChoice } from './memos.service';

type TgUser = { id: number; username?: string; first_name?: string };
type TgMessage = {
  message_id: number; chat: { id: number; type: string }; from?: TgUser; text?: string; caption?: string;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  photo?: { file_id: string; file_size?: number; width: number; height: number }[];
};
type TgUpdate = { update_id: number; message?: TgMessage; callback_query?: { id: string; from: TgUser; data?: string; message?: TgMessage } };
type Button = { text: string; callback_data: string };

/** Черновик в диалоге: найденные договоры, выбранный договор, данные из файла, ожидание своего ввода. */
interface ChatState {
  step: 'idle' | 'pick' | 'choose' | 'custom' | 'notfound';
  candidates?: string[];
  contractId?: string;
  extracted?: Extracted | null;
  method?: string;
  documentId?: string | null;
  file?: { filename: string; mime: string; size: number; sha256: string; path: string } | null;
}

const KINDS: Record<string, { kind: FileKind; name: string }> = {
  pdf: { kind: 'pdf', name: 'pdf' }, docx: { kind: 'docx', name: 'docx' }, jpg: { kind: 'image', name: 'jpg' }, jpeg: { kind: 'image', name: 'jpg' }, png: { kind: 'image', name: 'png' },
};
const HELP = 'Пришлите договор (PDF, Word .docx или фото/скан) — я найду его в реестре, посчитаю, сколько платить, и подготовлю служебную записку на оплату.\nМожно просто написать номер договора, например: 1241Ш';

/**
 * Бот документов (отдельный Telegram-бот, DOC_BOT_TOKEN): сотрудник присылает договор — бот читает его, находит договор
 * в реестре, предлагает процент к оплате (по графику / остаток / свой) и выпускает служебную записку: PDF + ссылка.
 * Работает только с привязанными пользователями приложения и только в личных чатах; права те же, что в приложении.
 */
@Injectable()
export class DocBotService {
  private log = new Logger('DocBot');
  private stopped = false;
  constructor(private prisma: PrismaService, private memos: MemosService, private auth: AuthService, private audit: AuditService) {}

  private cfg(): Config { return loadConfig(); }
  private base() { const c = this.cfg(); return `${(c.NODE_ENV === 'test' && c.DOC_BOT_API_BASE) || 'https://api.telegram.org'}`; }
  configured() { return !!this.cfg().DOC_BOT_TOKEN; }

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
    if (!user) {
      return this.send(chatId, 'Этот Telegram ещё не привязан к Procurement Finance.\nОткройте в приложении «Служебные записки» → «Подключить Telegram» и нажмите ссылку (или пришлите сюда команду /start с кодом).');
    }
    if (!user.permissions.includes('payments.create')) return this.send(chatId, 'У вашей роли нет права создавать заявки на оплату — служебную записку подготовить нельзя.');

    try {
      if (cq?.data) return await this.onButton(chatId, user, cq.data);
      if (u.message?.document || u.message?.photo) return await this.onFile(chatId, user, u.message);
      if (text === '/start' || text === '/help') return await this.send(chatId, `Здравствуйте, ${user.name}!\n${HELP}`);
      if (text === '/cancel') { await this.setState(chatId, { step: 'idle' }); return await this.send(chatId, 'Отменено.'); }
      if (text) return await this.onText(chatId, user, text);
    } catch (e) {
      const m = e instanceof HttpException ? (typeof e.getResponse() === 'object' ? (e.getResponse() as { message?: string }).message ?? e.message : e.message) : 'Внутренняя ошибка — попробуйте ещё раз.';
      if (!(e instanceof HttpException)) this.log.error((e as Error).stack ?? String(e));
      return this.send(chatId, `⚠ ${m}`);
    }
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
    await this.send(chatId, '📄 Читаю договор…');
    const buf = await this.download(fileId);
    const file = await storeBuffer(buf, name, this.cfg().UPLOAD_DIR);
    const ownInn = this.cfg().OWN_INN || (await this.memos.template()).ownInn || null;
    const r = await extractContract(this.cfg(), buf, KINDS[ext]!.kind, file.mime, ownInn);
    const ex = r.data;
    const found = [
      ex.contractNumber && `№ ${ex.contractNumber}${ex.contractDate ? ` от ${fmtDateRu(ex.contractDate)}` : ''}`,
      ex.supplierName && `${ex.supplierName}${ex.supplierInn ? `, ИНН ${ex.supplierInn}` : ''}`,
      ex.amount && `сумма ${fmtAmount(ex.amount)} ${ex.currency ?? ''}`.trim(),
      ex.paymentTerms.length && `график: ${ex.paymentTerms.map((t) => `${fmtPercent(t.percent)} %${t.label ? ` ${t.label}` : ''}`).join(' → ')}`,
    ].filter(Boolean);
    if (r.warning) await this.send(chatId, `⚠ ${r.warning}`);
    if (found.length) await this.send(chatId, `Из файла${r.method === 'ai' ? '' : ' (по тексту)'}:\n• ${found.join('\n• ')}`);
    const base: ChatState = { step: 'idle', extracted: ex, method: r.method, file };
    if (!ex.contractNumber) { await this.setState(chatId, { ...base, step: 'notfound' }); return this.send(chatId, 'Номер договора не найден в файле. Напишите его сообщением, например: 1241Ш'); }
    return this.lookup(chatId, user, ex.contractNumber, base);
  }

  private async onText(chatId: number, user: { id: string; email: string; name: string; permissions: readonly string[] }, text: string) {
    const st = await this.state(chatId);
    if (st.step === 'custom' && st.contractId) return this.createMemo(chatId, user, st, { custom: text });
    if (text.startsWith('/')) return this.send(chatId, HELP);
    // Иначе — номер договора (данные из ранее присланного файла сохраняются для выбора поставщика и графика)
    return this.lookup(chatId, user, text, { step: 'idle', extracted: st.step === 'notfound' || st.step === 'pick' ? st.extracted : null, method: st.method, file: st.step === 'notfound' || st.step === 'pick' ? st.file : null });
  }

  private async lookup(chatId: number, user: { id: string; email: string; name: string; permissions: readonly string[] }, number: string, base: ChatState) {
    const ex = base.extracted;
    const hits = await this.memos.findContracts({ number, inn: ex?.supplierInn, inns: ex?.supplierInns, supplierName: ex?.supplierName });
    if (hits.length === 1 && hits[0]!.sure) return this.choose(chatId, { ...base, contractId: hits[0]!.id }, user.id);
    if (hits.length) {
      await this.setState(chatId, { ...base, step: 'pick', candidates: hits.map((h) => h.id) });
      // Номер совпал, а поставщик в файле другой — не прикрепляем молча, спрашиваем
      const other = hits.every((h) => !h.sure);
      const head = other
        ? `В реестре есть договор «${number}», но у другого поставщика${ex?.supplierName ? ` (в файле — ${ex.supplierName})` : ''}. Если это он — выберите; если нет — нажмите «Отмена».`
        : `Нашлось несколько договоров «${number}». Выберите:`;
      const buttons: Button[][] = hits.map((h, i) => [{ text: `${shownContractNo(h.number).slice(0, 25)} · ${h.supplier.name.slice(0, 30)} · ${fmtAmount(h.amount.toString())} ${h.currency}`, callback_data: `pick:${i}` }]);
      buttons.push([{ text: '✖ Отмена', callback_data: 'cancel' }]);
      return this.send(chatId, head, buttons);
    }
    await this.setState(chatId, { ...base, step: 'notfound', extracted: ex ? { ...ex, contractNumber: ex.contractNumber ?? number } : null });
    const canCreate = user.permissions.includes('contracts.manage') && !!(ex?.supplierName && ex.amount && ex.currency);
    return this.send(chatId, `Договор «${number}» не найден в реестре. Если он записан под другим номером — напишите номер так, как он в таблице.${canCreate ? '\nИли создайте договор по данным файла:' : ''}`,
      canCreate ? [[{ text: '➕ Создать договор из файла', callback_data: 'newc' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]] : undefined);
  }

  /** Карточка договора с расчётом и вариантами суммы. */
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
    const fresh = st.extracted?.paymentTerms?.length && !g.terms.length ? await this.memos.contractState(c.id) : s;
    const gg = fresh.suggestion;
    const warn: string[] = [];
    if (st.extracted?.amount && !c.amount.equals(st.extracted.amount)) warn.push(`⚠ В файле сумма ${fmtAmount(st.extracted.amount)}, в реестре ${fmtAmount(c.amount.toString())} — проверьте.`);
    if (st.extracted?.currency && st.extracted.currency !== c.currency) warn.push(`⚠ В файле валюта ${st.extracted.currency}, в реестре ${c.currency}.`);
    const lines = [
      `📄 Договор №${shownContractNo(c.number)}${c.contractDate ? ` от ${fmtDateRu(c.contractDate.toISOString().slice(0, 10))}` : ''}`,
      `Поставщик: ${c.supplier.name}${c.supplier.taxId ? `, ИНН ${c.supplier.taxId}` : ''}`,
      c.project ? `Заказ/проект: ${c.project}` : null,
      `Сумма договора: ${fmtAmount(gg.amount)} ${c.currency}`,
      `Оплачено: ${fmtAmount(gg.paid)} (оплат: ${gg.paidCount})`,
      dec0(fresh.pending) ? null : `Уже в заявках (не оплачено): ${fmtAmount(fresh.pending)}`,
      `Остаток к оплате: ${fmtAmount(gg.remaining)} ${c.currency}`,
      gg.terms.length ? `График: ${gg.terms.map((t) => `${fmtPercent(t.percent)} %${t.label ? ` ${t.label}` : ''}`).join(' → ')}` : null,
      ...warn, '', `💡 ${gg.reason}`,
    ].filter((x) => x !== null) as string[];
    await this.setState(chatId, { ...st, step: 'choose', documentId, file: null });
    if (!gg.options.length) return this.send(chatId, lines.join('\n'));
    const buttons: Button[][] = gg.options.map((o) => [{ text: `${o.recommended ? '✅ ' : ''}${fmtPercent(o.percent)} % — ${fmtAmount(o.amount)} ${c.currency}`, callback_data: `opt:${o.key}` }]);
    buttons.push([{ text: '✏️ Другой процент или сумма', callback_data: 'custom' }], [{ text: '✖ Отмена', callback_data: 'cancel' }]);
    return this.send(chatId, `${lines.join('\n')}\n\nСколько оплачиваем?`, buttons);
  }

  private async onButton(chatId: number, user: { id: string; email: string; name: string; permissions: readonly string[] }, data: string) {
    const st = await this.state(chatId);
    if (data === 'cancel') { await this.setState(chatId, { step: 'idle' }); return this.send(chatId, 'Отменено. Пришлите другой договор, когда понадобится.'); }
    if (data.startsWith('pick:') && st.step === 'pick') {
      const id = st.candidates?.[Number(data.slice(5))];
      if (!id) return this.send(chatId, 'Список устарел — пришлите договор ещё раз.');
      return this.choose(chatId, { ...st, contractId: id, candidates: undefined }, user.id);
    }
    if (data === 'newc' && st.step === 'notfound' && st.extracted) {
      if (!user.permissions.includes('contracts.manage')) return this.send(chatId, 'Нет права создавать договоры.');
      const c = await this.memos.createContractFromExtract(st.extracted, user.id, user.email);
      await this.send(chatId, `Договор №${shownContractNo(c.number)} создан в реестре (проверьте его в приложении).`);
      return this.choose(chatId, { ...st, contractId: c.id }, user.id);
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

  private async createMemo(chatId: number, user: { id: string; email: string; name: string }, st: ChatState, choice: MemoChoice) {
    let memo;
    try {
      memo = await this.memos.create({ contractId: st.contractId!, choice, userId: user.id, userName: user.name, userEmail: user.email, source: 'BOT', documentId: st.documentId, extracted: st.extracted ?? null });
    } catch (e) {
      // Ошибка ввода своей суммы — остаёмся в режиме ввода
      if (e instanceof BadRequestException && 'custom' in choice) return this.send(chatId, `⚠ ${(e.getResponse() as { message?: string }).message ?? e.message}\nПопробуйте ещё раз или нажмите /cancel.`);
      throw e;
    }
    await this.setState(chatId, { step: 'idle' });
    const { buf, filename } = await this.memos.pdf(memo.id);
    const url = this.memos.publicUrl(memo.viewToken);
    await this.sendPdf(chatId, buf, filename, `Служебная записка ${memo.number}: ${fmtAmount(memo.amount.toString())} ${memo.currency}, ${memo.note}`);
    return this.send(chatId, `✅ Служебная записка ${memo.number} готова, заявка на оплату создана (ждёт согласования).\nПосмотреть и распечатать: ${url}`);
  }
}

const dec0 = (s: string) => Number(s) === 0;
