import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { SHEETS_FIELDS, sheetsApiToSheetData } from '@pf/shared/import';
import type { SheetData } from '@pf/shared/import';
import { loadConfig } from '../config';

export const SCOPES = 'openid email https://www.googleapis.com/auth/spreadsheets.readonly';
/** Для записи данных приложения в таблицу нужно полное разрешение на таблицы (чтение и запись); просим его отдельно и только по желанию администратора. */
// drive.file — доступ ТОЛЬКО к файлам, созданным самим приложением (папка резервных копий), а не ко всему Диску.
export const SCOPES_WRITE = 'openid email https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const scopeCanDrive = (scope: string) => scope.split(/\s+/).includes(DRIVE_SCOPE);
export const scopeCanWrite = (scope: string) => scope.split(/\s+/).includes('https://www.googleapis.com/auth/spreadsheets');
const MAX_BYTES = 25 * 1024 * 1024;

export class GoogleAccessError extends UnprocessableEntityException {
  constructor(message: string) { super({ message, code: 'GOOGLE_ACCESS_REQUIRED' }); }
}

/** Принимаем только ссылки docs.google.com/spreadsheets/d/<id>: произвольные адреса недопустимы (защита от SSRF). */
export function parseSpreadsheetUrl(input: string): { id: string; gid: string | null } {
  let u: URL;
  try { u = new URL(input.trim()); } catch { throw new UnprocessableEntityException('Это не ссылка. Вставьте адрес таблицы вида https://docs.google.com/spreadsheets/d/…'); }
  const m = /^\/spreadsheets\/(?:u\/\d+\/)?d\/([\w-]{20,100})(?:\/|$)/.exec(u.pathname);
  if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com' || !m) {
    throw new UnprocessableEntityException('Нужна ссылка на Google Таблицу: https://docs.google.com/spreadsheets/d/…');
  }
  const gid = /[#&?]gid=(\d+)/.exec(u.hash + u.search)?.[1] ?? null;
  return { id: m[1], gid };
}

// ---- Шифрование refresh-токенов (AES-256-GCM). Ключ — только из окружения, в БД и Git его нет ----
const key = () => {
  const k = loadConfig().TOKEN_ENCRYPTION_KEY;
  if (!k) throw new UnprocessableEntityException('На сервере не задан TOKEN_ENCRYPTION_KEY — подключение Google-аккаунта недоступно');
  return createHash('sha256').update(k).digest();
};
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
export function decryptSecret(enc: string): string {
  const b = Buffer.from(enc, 'base64');
  const d = createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

@Injectable()
export class GoogleClient {
  private cfg = () => loadConfig();

  private allowedHost(h: string) {
    const t = this.cfg().NODE_ENV === 'test';
    return h === 'docs.google.com' || h.endsWith('.google.com') || h.endsWith('.googleusercontent.com') || (t && (h === 'localhost' || h === '127.0.0.1'));
  }

  /** Публичная таблица («Все, у кого есть ссылка»): скачиваем XLSX-экспорт. Без ключей и без входа в аккаунт. */
  async fetchPublicXlsx(id: string): Promise<Buffer> {
    let url = `${this.cfg().google.docsBase}/spreadsheets/d/${id}/export?format=xlsx`;
    for (let hop = 0; hop < 6; hop++) {
      let res: Response;
      try { res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(60_000), headers: { 'user-agent': 'ProcurementFinance/1.0' } }); }
      catch { throw new UnprocessableEntityException('Не удалось связаться с Google. Проверьте подключение сервера к интернету.'); }
      if (res.status >= 300 && res.status < 400) {
        const next = new URL(res.headers.get('location') ?? '', url);
        if (!this.allowedHost(next.hostname)) throw new UnprocessableEntityException('Google вернул недопустимое перенаправление');
        url = next.href; continue;
      }
      if (res.status === 404) throw new UnprocessableEntityException('Таблица не найдена — проверьте ссылку');
      const ct = res.headers.get('content-type') ?? '';
      if (res.status !== 200 || ct.includes('text/html')) {
        throw new GoogleAccessError('Таблица закрыта. Откройте доступ «Все, у кого есть ссылка → Читатель» или подключите Google-аккаунт, у которого есть доступ.');
      }
      const len = Number(res.headers.get('content-length') ?? 0);
      if (len > MAX_BYTES) throw new UnprocessableEntityException('Таблица слишком большая (более 25 МБ)');
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_BYTES) throw new UnprocessableEntityException('Таблица слишком большая (более 25 МБ)');
      if (!(buf[0] === 0x50 && buf[1] === 0x4b)) throw new GoogleAccessError('Google вернул не таблицу — вероятно, доступ закрыт.');
      return buf;
    }
    throw new UnprocessableEntityException('Слишком много перенаправлений при загрузке таблицы');
  }

  // ---- OAuth ----
  authUrl(state: string, write = false): string {
    const c = this.cfg(), g = c.google;
    if (!g.oauthConfigured) throw new UnprocessableEntityException('Вход через Google не настроен на сервере (GOOGLE_CLIENT_ID/SECRET/REDIRECT_URI, TOKEN_ENCRYPTION_KEY)');
    const p = new URLSearchParams({ client_id: c.GOOGLE_CLIENT_ID!, redirect_uri: c.GOOGLE_REDIRECT_URI!, response_type: 'code', scope: write ? SCOPES_WRITE : SCOPES, access_type: 'offline', prompt: 'consent', state });
    return `${g.authUrl}?${p}`;
  }

  private async token(body: Record<string, string>) {
    const c = this.cfg();
    const res = await fetch(c.google.tokenUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(30_000),
      body: new URLSearchParams({ client_id: c.GOOGLE_CLIENT_ID!, client_secret: c.GOOGLE_CLIENT_SECRET!, ...body }),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new GoogleAccessError(json?.error === 'invalid_grant' ? 'Доступ Google отозван или истёк — подключите аккаунт заново.' : `Google отклонил запрос (${json?.error ?? res.status})`);
    return json as { access_token: string; refresh_token?: string; id_token?: string; scope?: string };
  }

  async exchangeCode(code: string) {
    const t = await this.token({ grant_type: 'authorization_code', code, redirect_uri: this.cfg().GOOGLE_REDIRECT_URI! });
    if (!t.refresh_token) throw new UnprocessableEntityException('Google не выдал долгосрочный доступ. Отзовите доступ приложения в аккаунте Google и подключитесь снова.');
    let email: string | null = null;
    try { email = JSON.parse(Buffer.from((t.id_token ?? '').split('.')[1] ?? '', 'base64url').toString('utf8')).email ?? null; } catch { /* email необязателен */ }
    const granted = t.scope ?? SCOPES;
    if (!granted.includes('spreadsheets')) throw new UnprocessableEntityException('Не выдано разрешение на чтение таблиц');
    return { refreshToken: t.refresh_token, email, scope: granted, canWrite: scopeCanWrite(granted) };
  }

  accessToken(refreshTokenEnc: string) {
    return this.token({ grant_type: 'refresh_token', refresh_token: decryptSecret(refreshTokenEnc) }).then((t) => t.access_token);
  }

  /** Чтение через Sheets API (права только на чтение). Возвращает листы в той же модели, что и XLSX. */
  async fetchViaApi(id: string, accessToken: string): Promise<{ title: string; sheets: SheetData[] }> {
    const url = `${this.cfg().google.apiBase}/v4/spreadsheets/${id}?includeGridData=true&fields=${encodeURIComponent(SHEETS_FIELDS)}`;
    let res: Response;
    try { res = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(90_000) }); }
    catch { throw new UnprocessableEntityException('Не удалось связаться с Google Sheets API'); }
    if (res.status === 401 || res.status === 403) throw new GoogleAccessError('У подключённого Google-аккаунта нет доступа к этой таблице.');
    if (res.status === 404) throw new UnprocessableEntityException('Таблица не найдена — проверьте ссылку');
    if (!res.ok) throw new UnprocessableEntityException(`Google Sheets API вернул ошибку ${res.status}`);
    return sheetsApiToSheetData(await res.json());
  }

  /**
   * gid листа по названию — для ссылки прямо на строку договора: из таблицы, открытой по ссылке (htmlview: имена листов и их gid),
   * иначе через Sheets API (если подключён аккаунт). Не нашли — null.
   */
  async sheetGid(src: { spreadsheetId: string; sheetName: string }, accessToken?: string | null): Promise<string | null> {
    const c = this.cfg();
    try {
      const res = await fetch(`${c.google.docsBase}/spreadsheets/d/${src.spreadsheetId}/htmlview`, { signal: AbortSignal.timeout(5_000), headers: { 'user-agent': 'ProcurementFinance/1.0' } });
      if (res.ok) {
        const html = await res.text();
        for (const m of html.matchAll(/items\.push\(\{name: "((?:[^"\\]|\\.)*)", pageUrl: "[^"]*", gid: "(\d+)"/g)) {
          let name = m[1]!;
          try { name = JSON.parse(`"${name}"`); } catch { /* имя без экранирования */ }
          if (name === src.sheetName) return m[2]!;
        }
      }
    } catch { /* нет доступа — пробуем дальше */ }
    if (accessToken) {
      try {
        const res = await fetch(`${c.google.apiBase}/v4/spreadsheets/${src.spreadsheetId}?fields=sheets.properties(sheetId,title)`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(5_000) });
        if (res.ok) {
          const j = (await res.json()) as { sheets?: { properties?: { sheetId?: number; title?: string } }[] };
          const s = j.sheets?.find((x) => x.properties?.title === src.sheetName);
          if (s?.properties?.sheetId !== undefined) return String(s.properties.sheetId);
        }
      } catch { /* нет сети */ }
    }
    return null;
  }

  /** Запись значений в ячейки (values:batchUpdate). Числа остаются числами (USER_ENTERED), формулы не затираются: пишем только значения, которые заданы. */
  async writeValues(id: string, accessToken: string, data: { range: string; values: (string | number | null)[][] }[]): Promise<void> {
    if (!data.length) return;
    const url = `${this.cfg().google.apiBase}/v4/spreadsheets/${id}/values:batchUpdate`;
    let res: Response;
    try {
      res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(60_000), body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }) });
    } catch { throw new UnprocessableEntityException('Не удалось связаться с Google Sheets API'); }
    if (res.status === 401 || res.status === 403) throw new GoogleAccessError('Нет права записи в таблицу: подключите Google-аккаунт с разрешением на запись.');
    if (!res.ok) throw new UnprocessableEntityException(`Google Sheets API не принял запись (ошибка ${res.status})`);
  }
  /** Заливка строк (spreadsheets:batchUpdate, repeatCell): color — цвет 0..1, null — убрать заливку. Меняется только цвет фона, значения и прочее оформление — нет. */
  async paintRows(id: string, accessToken: string, sheetId: number, rows: { row: number; cols: number; color: { red: number; green: number; blue: number } | null }[]): Promise<void> {
    if (!rows.length) return;
    const requests = rows.map((r) => ({
      repeatCell: {
        range: { sheetId, startRowIndex: r.row - 1, endRowIndex: r.row, startColumnIndex: 0, endColumnIndex: r.cols },
        cell: { userEnteredFormat: r.color ? { backgroundColor: r.color } : {} },
        fields: 'userEnteredFormat.backgroundColor',
      },
    }));
    let res: Response;
    try {
      res = await fetch(`${this.cfg().google.apiBase}/v4/spreadsheets/${id}:batchUpdate`, { method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(60_000), body: JSON.stringify({ requests }) });
    } catch { throw new UnprocessableEntityException('Не удалось связаться с Google Sheets API'); }
    if (res.status === 401 || res.status === 403) throw new GoogleAccessError('Нет права записи в таблицу: подключите Google-аккаунт с разрешением на запись.');
    if (!res.ok) throw new UnprocessableEntityException(`Google Sheets API не принял оформление (ошибка ${res.status})`);
  }
  /** Цвет фона ячеек одной колонки (строки from..to): для сверки окраски строк с оплатой. null — без заливки. */
  async columnColors(id: string, accessToken: string, sheetName: string, col: string, from: number, to: number): Promise<Map<number, { red: number; green: number; blue: number } | null>> {
    const range = `'${sheetName.replace(/'/g, "''")}'!${col}${from}:${col}${to}`;
    const url = `${this.cfg().google.apiBase}/v4/spreadsheets/${id}?includeGridData=true&ranges=${encodeURIComponent(range)}&fields=${encodeURIComponent('sheets(data(startRow,rowData(values(userEnteredFormat.backgroundColor))))')}`;
    const res = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new UnprocessableEntityException(`Google Sheets API: цвета строк не прочитаны (ошибка ${res.status})`);
    const j = (await res.json()) as { sheets?: { data?: { startRow?: number; rowData?: { values?: { userEnteredFormat?: { backgroundColor?: { red?: number; green?: number; blue?: number } } }[] }[] }[] }[] };
    const out = new Map<number, { red: number; green: number; blue: number } | null>();
    const data = j.sheets?.[0]?.data?.[0];
    const start = (data?.startRow ?? from - 1) + 1;
    for (let i = from; i <= to; i++) {
      const bg = data?.rowData?.[i - start]?.values?.[0]?.userEnteredFormat?.backgroundColor;
      // белый и «нет заливки» — одно и то же; в ответе Google отсутствующий канал = 0
      const c = bg ? { red: bg.red ?? 0, green: bg.green ?? 0, blue: bg.blue ?? 0 } : null;
      out.set(i, c && !(c.red > 0.99 && c.green > 0.99 && c.blue > 0.99) ? c : null);
    }
    return out;
  }
}
