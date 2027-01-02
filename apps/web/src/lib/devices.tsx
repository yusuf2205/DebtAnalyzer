'use client';
import Link from 'next/link';
import QRCode from 'qrcode';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { LOGO_PATH } from './logo';
import { Modal } from './ui';

/** Телефон или планшет (по браузеру) — для подписей «на телефоне» / «на компьютере». */
export const isMobileUa = () => typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);

const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  if (m < 1) return 'только что';
  if (m < 60) return `${m} мин назад`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} ч назад` : new Date(iso).toLocaleDateString('ru-RU');
};

/**
 * Фирменный QR-код (рисуется на устройстве, без внешних сервисов): круглые точки с зелёным переходом,
 * скруглённые «глаза» по углам и логотип в центре. Коррекция ошибок «H» (до 30 %) — логотип
 * закрывает меньше 6 % площади, так что код читается любой камерой.
 */
export function qrSvg(value: string, uid = 'qr'): string {
  const q = QRCode.create(value, { errorCorrectionLevel: 'H' });
  const n = q.modules.size;
  const at = (r: number, c: number) => q.modules.get(r, c) === 1;
  const m = 2; // тихая зона вокруг кода, в модулях
  const full = n + m * 2;
  // Место под логотип: квадрат в центре ≈ 24 % стороны, выровнен по сетке.
  let k = Math.round(n * 0.24); if ((n - k) % 2) k++;
  const l0 = (n - k) / 2, l1 = l0 + k;
  const inEye = (r: number, c: number) => (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
  const inLogo = (r: number, c: number) => r >= l0 - 0.5 && r < l1 + 0.5 && c >= l0 - 0.5 && c < l1 + 0.5;
  const g = `${uid}g`;
  // «Перетекающие» точки: соседние модули сливаются, свободные углы скруглены (одиночная точка — кружок).
  // Читается так же надёжно, как обычный квадратный код (проверено декодером на размерах 100–500 px).
  const on = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && at(r, c) && !inEye(r, c) && !inLogo(r, c);
  let dots = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!on(r, c)) continue;
    const N = on(r - 1, c), S = on(r + 1, c), W = on(r, c - 1), E = on(r, c + 1);
    const tl = !N && !W ? 0.5 : 0, tr = !N && !E ? 0.5 : 0, br = !S && !E ? 0.5 : 0, bl = !S && !W ? 0.5 : 0;
    const x = c + m, y = r + m;
    const arc = (rad: number, dx: number, dy: number) => (rad ? `a${rad} ${rad} 0 0 1 ${dx * rad} ${dy * rad}` : '');
    dots += `M${x + tl} ${y}H${x + 1 - tr}${arc(tr, 1, 1)}V${y + 1 - br}${arc(br, -1, 1)}H${x + bl}${arc(bl, -1, -1)}V${y + tl}${arc(tl, 1, -1)}z`;
  }
  const eye = (r: number, c: number) => {
    const x = c + m, y = r + m;
    return `<rect x="${x + 0.5}" y="${y + 0.5}" width="6" height="6" rx="2" fill="none" stroke="url(#${g})" stroke-width="1"/>`
      + `<rect x="${x + 2}" y="${y + 2}" width="3" height="3" rx="1" fill="url(#${g})"/>`;
  };
  const lx = l0 + m, ls = k; // подложка логотипа
  const pad = ls * 0.16, inner = ls - pad * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="geometricPrecision">`
    + `<defs><linearGradient id="${g}" x1="0" y1="0" x2="${full}" y2="${full}" gradientUnits="userSpaceOnUse">`
    + `<stop offset="0" stop-color="#1f3d27"/><stop offset=".55" stop-color="#3b6a44"/><stop offset="1" stop-color="#1d4a4a"/></linearGradient></defs>`
    + `<rect width="${full}" height="${full}" rx="${full * 0.06}" fill="#fff"/>`
    + `<path d="${dots}" fill="url(#${g})"/>`
    + eye(0, 0) + eye(0, n - 7) + eye(n - 7, 0)
    + `<rect x="${lx}" y="${lx}" width="${ls}" height="${ls}" rx="${ls * 0.28}" fill="#fff" stroke="url(#${g})" stroke-width=".35"/>`
    + `<g transform="translate(${lx + pad} ${lx + pad}) scale(${inner / 536})"><path d="${LOGO_PATH}" fill="#2f5a37"/></g>`
    + `</svg>`;
}

export function QrCode({ value, size = 220, label }: { value: string; size?: number; label: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const svg = useMemo(() => { try { return qrSvg(value, `q${uid}`); } catch { return ''; } }, [value, uid]);
  return <div className="qr-box qr-fancy" role="img" aria-label={label} data-qr={value} style={{ width: size, height: size }} dangerouslySetInnerHTML={{ __html: svg }} />;
}

/** Заголовок открытой страницы: первый заголовок в содержимом (номер договора, название контрагента…). */
export const pageTitle = () => (document.querySelector('main h1')?.textContent ?? document.title).replace(/\s+/g, ' ').trim().slice(0, 150);

/**
 * «Открыть на телефоне / на компьютере»: QR-код этой страницы (навести камеру телефона) и отправка уведомлением
 * на другие устройства сотрудника, где включены уведомления.
 */
export function SendToDevice({ onClose }: { onClose: () => void }) {
  const mobile = isMobileUa();
  const [url] = useState(() => location.href);
  const [msg, setMsg] = useState('');
  const pick = useRef<HTMLInputElement>(null);
  const [sentFile, setSentFile] = useState<Sent | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true); setMsg('');
    try {
      const r = await api<{ sent: number }>('POST', '/devices/send', { path: location.pathname + location.search, title: pageTitle() });
      setMsg(r.sent
        ? `✅ Отправлено на ${r.sent === 1 ? 'устройство' : `устройства (${r.sent})`} — нажмите на уведомление, и откроется эта страница.`
        : `На других устройствах не включены уведомления. ${mobile ? 'Включите их в колокольчике на компьютере' : 'Откройте колокольчик на телефоне и включите уведомления'} — или ${mobile ? 'откройте ссылку' : 'наведите камеру телефона на QR-код'}.`);
    } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Modal title={mobile ? 'Открыть на компьютере' : 'Открыть на телефоне'} onClose={onClose}>
      <p className="text-sm">{mobile ? 'Эта страница откроется на вашем компьютере — там, где вы вошли и включили уведомления.' : 'Наведите камеру телефона на QR-код — откроется эта же страница. Или отправьте её уведомлением на телефон.'}</p>
      {!mobile && <div className="grid place-items-center py-1"><QrCode value={url} label="QR-код этой страницы" /></div>}
      <button type="button" className="btn btn-primary w-full" disabled={busy} onClick={send}>📲 {busy ? 'Отправляю…' : mobile ? 'Отправить на компьютер' : 'Отправить уведомлением на телефон'}</button>
      {msg && <p className="text-sm" role="status">{msg}</p>}
      {!mobile && <>
        <input ref={pick} type="file" hidden aria-label="Файл для телефона" onChange={async (e) => {
          const f = e.target.files?.[0]; e.target.value = '';
          if (!f) return;
          setBusy(true); setMsg('');
          try { setSentFile(await sendFileToDevice(f, f.name)); } catch (er) { setMsg((er as Error).message); } finally { setBusy(false); }
        }} />
        <button type="button" className="btn w-full" disabled={busy} onClick={() => pick.current?.click()}>📎 Отправить файл с компьютера на телефон</button>
      </>}
      {sentFile && <SentFile r={sentFile} onClose={() => setSentFile(null)} />}
    </Modal>
  );
}

/** Имя файла из ответа сервера (Content-Disposition: filename*=UTF-8''…). */
function fileNameOf(res: Response, fallback: string) {
  const cd = res.headers.get('content-disposition') ?? '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1];
  if (star) { try { return decodeURIComponent(star); } catch { /* как есть */ } }
  return /filename="?([^";]+)"?/i.exec(cd)?.[1] ?? fallback;
}

type Sent = { sent: number; path: string; name: string };

/** Отправить файл на свои другие устройства (push со ссылкой; на телефоне — «Открыть» или «Переслать»). */
export async function sendFileToDevice(file: Blob, name: string): Promise<Sent> {
  const fd = new FormData(); fd.append('name', name); fd.append('file', file, name);
  return api<Sent>('POST', '/devices/send-file', fd);
}

/** Результат отправки: уведомление ушло или нет + QR-код ссылки (телефон может просто навести камеру). */
function SentFile({ r, onClose }: { r: Sent; onClose: () => void }) {
  return (
    <Modal title="Файл на телефон" onClose={onClose}>
      <p className="text-sm">📄 <b>{r.name}</b></p>
      <p className="text-sm" role="status">{r.sent
        ? `✅ Отправлено на ${r.sent === 1 ? 'телефон' : `устройства (${r.sent})`} — нажмите на уведомление, чтобы открыть или переслать файл.`
        : 'На телефоне не включены уведомления (колокольчик на телефоне → «Включить уведомления»). Пока можно навести камеру телефона на QR-код:'}</p>
      <div className="grid place-items-center py-1"><QrCode value={`${location.origin}${r.path}`} label="QR-код файла" /></div>
      <p className="muted text-xs">Ссылка действует сутки и открывается только под вашим именем.</p>
    </Modal>
  );
}

/**
 * Кнопка «📲 На телефон» у документа (акт сверки, записка, договор): файл скачивается здесь же и уходит на телефон.
 * Только на компьютере — на телефоне файл и так под рукой.
 */
export function ToPhone({ href, name, label = '📲 На телефон', className = 'btn btn-sm' }: { href: string; name: string; label?: string; className?: string }) {
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [r, setR] = useState<Sent | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { setShow(!isMobileUa()); }, []);
  if (!show) return null;
  const go = async () => {
    setBusy(true); setError('');
    try {
      const res = await fetch(href, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`Не удалось получить файл (${res.status})`);
      const blob = await res.blob();
      setR(await sendFileToDevice(blob, fileNameOf(res, name)));
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <>
      <button type="button" className={className} disabled={busy} onClick={go} title="Отправить файл на свой телефон" aria-label={`На телефон: ${name}`}>{busy ? 'Отправляю…' : label}</button>
      {error && <span className="b-err text-xs" role="alert">{error}</span>}
      {r && <SentFile r={r} onClose={() => setR(null)} />}
    </>
  );
}

const PLACE = /^\/(contracts|suppliers|payments|payment-requests|projects|memos|prices)\/(?!new\b)[^/?#]+/;

/**
 * «Продолжить с того места»: карточка, открытая последней на этом устройстве, запоминается; на другом устройстве
 * сверху предлагается открыть её («вы смотрели договор №… на компьютере»).
 */
export function ContinueBar({ path }: { path: string }) {
  type Place = { id: string; path: string; title: string; at: string; device: string; mobile: boolean };
  const [place, setPlace] = useState<Place | null>(null);
  useEffect(() => {
    if (!PLACE.test(path)) return;
    const t = setTimeout(() => {
      const title = pageTitle();
      if (title) api('PUT', '/devices/place', { path: location.pathname + location.search, title }).catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, [path]);
  const check = useCallback(() => {
    if (document.hidden) return;
    api<{ place: Place | null }>('GET', '/devices/continue').then((r) => {
      const p = r.place;
      let seen = ''; try { seen = localStorage.getItem('pf-continue-seen') ?? ''; } catch {}
      setPlace(p && seen !== `${p.id}@${p.at}` && p.path !== location.pathname + location.search ? p : null);
    }).catch(() => {});
  }, []);
  useEffect(() => {
    check();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => { document.removeEventListener('visibilitychange', check); window.removeEventListener('focus', check); };
  }, [check]);
  useEffect(() => { setPlace((p) => (p && p.path === path ? null : p)); }, [path]);
  if (!place) return null;
  const hide = () => { try { localStorage.setItem('pf-continue-seen', `${place.id}@${place.at}`); } catch {} setPlace(null); };
  return (
    <div className="continue-bar" role="status">
      <span aria-hidden="true">{place.mobile ? '📱' : '💻'}</span>
      <span className="flex-1 min-w-0">Продолжить: <b>{place.title}</b> <span className="muted text-sm">— открыто {place.mobile ? 'на телефоне' : 'на компьютере'} ({place.device}), {ago(place.at)}</span></span>
      <Link href={place.path} className="btn btn-sm btn-primary" onClick={hide}>Открыть</Link>
      <button type="button" className="btn btn-sm btn-ghost" onClick={hide} aria-label="Скрыть">✕</button>
    </div>
  );
}

/**
 * Общий черновик формы: сохраняется на сервере, пока сотрудник заполняет (начали на телефоне — продолжили на компьютере).
 * Открыли форму, а черновик уже есть — предлагается продолжить его или удалить. После отправки формы — clear().
 */
export function useSharedDraft<T extends Record<string, unknown>>(key: string | null, value: T, restore: (v: T) => void, isEmpty: (v: T) => boolean) {
  type Offer = { data: T; device: string | null; updatedAt: string };
  const [offer, setOffer] = useState<Offer | null>(null);
  const [ready, setReady] = useState(false);
  const emptyRef = useRef(isEmpty); emptyRef.current = isEmpty;
  useEffect(() => {
    if (!key) return;
    setReady(false);
    api<{ draft: Offer | null }>('GET', `/devices/drafts/${key}`)
      .then((r) => { if (r.draft && !emptyRef.current(r.draft.data)) setOffer(r.draft); })
      .catch(() => {}).finally(() => setReady(true));
  }, [key]);
  const json = JSON.stringify(value);
  const initial = useRef(json);
  const touched = useRef(false);   // форма ещё не менялась — ничего не сохраняем и не удаляем
  if (json !== initial.current) touched.current = true;
  // начали заполнять, не ответив на предложение, — значит, заново: предложение скрывается, сохраняется новый черновик
  const shownWith = useRef<string | null>(null);
  useEffect(() => { shownWith.current = offer ? json : null; }, [offer]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (offer && shownWith.current !== null && json !== shownWith.current) setOffer(null); }, [json, offer]);
  useEffect(() => {
    if (!key || !ready || offer || !touched.current) return;
    const t = setTimeout(() => {
      const v = JSON.parse(json) as T;
      (emptyRef.current(v) ? api('DELETE', `/devices/drafts/${key}`) : api('PUT', `/devices/drafts/${key}`, { data: v })).catch(() => {});
    }, 1000);
    return () => clearTimeout(t);
  }, [json, key, offer, ready]);
  return {
    offer,
    take: () => { if (offer) restore(offer.data); setOffer(null); },
    discard: () => { setOffer(null); if (key) api('DELETE', `/devices/drafts/${key}`).catch(() => {}); },
    clear: () => { if (key) api('DELETE', `/devices/drafts/${key}`).catch(() => {}); },
  };
}

export function DraftOffer({ d }: { d: ReturnType<typeof useSharedDraft<any>> }) {
  if (!d.offer) return null;
  return (
    <div className="panel p-3 flex flex-wrap items-center gap-2 draft-offer" role="status">
      <span className="flex-1 min-w-0">📝 Есть незаконченный черновик{d.offer.device ? ` (${d.offer.device})` : ''}, {ago(d.offer.updatedAt)}. Продолжить заполнение?</span>
      <button type="button" className="btn btn-sm btn-primary" onClick={d.take}>Продолжить черновик</button>
      <button type="button" className="btn btn-sm" onClick={d.discard}>Начать заново</button>
    </div>
  );
}

/**
 * Без интернета: страницы и списки, открытые раньше на этом устройстве, показываются из сохранённой копии
 * (служебный скрипт отмечает такие ответы). Сверху — плашка, что данные могут быть не последними.
 */
export function OfflineBar() {
  const [off, setOff] = useState(false);
  const [at, setAt] = useState<string | null>(null);
  useEffect(() => {
    const on = () => { setOff(false); setAt(null); };
    const offline = () => setOff(true);
    const cached = (e: Event) => { setOff(true); const d = (e as CustomEvent<string | null>).detail; if (d) setAt((a) => (a && a < d ? a : d)); };
    if (!navigator.onLine) setOff(true);
    window.addEventListener('online', on); window.addEventListener('offline', offline); window.addEventListener('pf-offline-data', cached);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', offline); window.removeEventListener('pf-offline-data', cached); };
  }, []);
  if (!off) return null;
  return (
    <div className="offline-bar" role="status">
      📴 Нет интернета — показаны сохранённые на этом устройстве данные{at ? ` от ${new Date(at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}` : ''}. Изменения станут доступны, когда связь появится.
    </div>
  );
}

export { clearOfflineData } from './offline';
