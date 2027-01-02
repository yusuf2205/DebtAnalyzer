'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';

/**
 * Телефон отсканировал QR-код с компьютера (ссылка /link#id.секрет — секрет в «#», на сервер с адресом он не уходит):
 * — вход на компьютере: видно, какой компьютер просит войти, — «Разрешить» / «Отклонить»;
 * — «Сфотографировать телефоном»: камера или файл — снимок сразу появляется в «Загрузить договор» на компьютере.
 * Без ссылки — сканер QR-кодов (камера телефона) для тех же QR-кодов и «Открыть на телефоне».
 */
type Info = { kind: 'login' | 'scan'; status: string; device: string; ip: string | null; createdAt: string; expiresAt: string; files: number };

export default function LinkPage() {
  const [ref, setRef] = useState<{ id: string; secret: string } | null | undefined>(undefined);
  useEffect(() => {
    const read = () => {
      const m = /^#([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,100})$/i.exec(location.hash);
      setRef(m ? { id: m[1]!, secret: m[2]! } : null);
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);
  if (ref === undefined) return null;
  return ref ? <LinkAction refv={ref} /> : <Scanner />;
}

function LinkAction({ refv }: { refv: { id: string; secret: string } }) {
  const { me } = useSession();
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState('');
  const [done, setDone] = useState<'' | 'approved' | 'denied'>('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Info>('POST', '/devices/links/info', refv).then(setInfo).catch((e) => setError((e as Error).message)); }, [refv]);

  const act = async (what: 'approve' | 'deny') => {
    setBusy(true); setError('');
    try { await api('POST', `/devices/links/${what}`, refv); setDone(what === 'approve' ? 'approved' : 'denied'); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  if (error) return <Box title="QR-код"><p className="b-err" role="alert">{error}</p><Link className="btn" href="/link">📷 Сканировать другой QR-код</Link></Box>;
  if (!info) return <Box title="QR-код"><p className="muted" role="status">Проверяю QR-код…</p></Box>;
  if (info.kind === 'scan') return <Capture refv={refv} info={info} />;
  if (done === 'approved') return <Box title="Вход на компьютере"><p className="b-ok font-semibold" role="status">✅ Вход разрешён — компьютер откроет сайт сам через пару секунд.</p><Link className="btn" href="/dashboard">На главную</Link></Box>;
  if (done === 'denied') return <Box title="Вход на компьютере"><p role="status">Вход отклонён. Компьютер не получил доступа.</p><Link className="btn" href="/dashboard">На главную</Link></Box>;
  const used = info.status !== 'pending';
  return (
    <Box title="Войти на компьютере?">
      <p>Компьютер просит войти под вашим именем{me ? <> — <b>{me.name}</b></> : null}:</p>
      <div className="panel p-3 text-sm space-y-0.5">
        <div>💻 <b>{info.device}</b></div>
        {info.ip && <div className="muted">IP-адрес: {info.ip}</div>}
        <div className="muted">QR-код показан в {new Date(info.createdAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</div>
      </div>
      <p className="b-warn text-sm">⚠ Разрешайте, только если этот QR-код сейчас на экране <b>вашего</b> компьютера. Никому не пересылайте снимок QR-кода.</p>
      {used ? <p className="muted" role="status">Этот QR-код уже использован — обновите его на компьютере.</p> : (
        <div className="flex gap-2 flex-wrap">
          <button className="btn btn-primary" disabled={busy} onClick={() => act('approve')}>✅ Разрешить вход</button>
          <button className="btn" disabled={busy} onClick={() => act('deny')}>Отклонить</button>
        </div>)}
    </Box>
  );
}

/** Телефон как сканер: снимок камерой или файл → сразу на компьютер. */
function Capture({ refv, info }: { refv: { id: string; secret: string }; info: Info }) {
  const [sent, setSent] = useState<{ name: string; ok: boolean; error?: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const cam = useRef<HTMLInputElement>(null), pick = useRef<HTMLInputElement>(null);
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    for (const f of Array.from(files)) {
      const name = f.name && f.name !== 'image.jpg' ? f.name : `Снимок ${new Date().toLocaleTimeString('ru-RU').replace(/:/g, '-')}.jpg`;
      const fd = new FormData(); fd.append('id', refv.id); fd.append('secret', refv.secret); fd.append('file', f, name);
      try { await api('POST', '/devices/scan/files', fd); setSent((s) => [...s, { name, ok: true }]); }
      catch (e) { setSent((s) => [...s, { name, ok: false, error: (e as Error).message }]); }
    }
    setBusy(false);
  };
  return (
    <Box title="Снимок для компьютера">
      <p className="text-sm">Сфотографируйте договор, накладную или платёжку — снимок сразу появится в «Загрузить договор» на компьютере ({info.device}).</p>
      <input ref={cam} type="file" hidden accept="image/*" capture="environment" aria-label="Снимок камерой" onChange={(e) => { upload(e.target.files); e.target.value = ''; }} />
      <input ref={pick} type="file" hidden multiple accept=".pdf,.docx,image/*" aria-label="Файл с телефона" onChange={(e) => { upload(e.target.files); e.target.value = ''; }} />
      <div className="grid gap-2">
        <button className="btn btn-primary" style={{ padding: '14px' }} disabled={busy} onClick={() => cam.current?.click()}>📷 Сфотографировать</button>
        <button className="btn" disabled={busy} onClick={() => pick.current?.click()}>📎 Выбрать файл (PDF, Word, фото)</button>
      </div>
      {busy && <p className="muted" role="status">Отправляю на компьютер…</p>}
      {sent.length > 0 && <ul className="space-y-1" aria-label="Отправлено">{sent.map((s, i) => <li key={i} className={s.ok ? 'b-ok' : 'b-err'}>{s.ok ? `✅ ${s.name} — на компьютере` : `✕ ${s.name}: ${s.error}`}</li>)}</ul>}
      {sent.some((s) => s.ok) && <p className="muted text-sm">Можно сфотографировать ещё страницы — или вернуться к компьютеру.</p>}
    </Box>
  );
}

/** Сканер QR-кодов камерой телефона (где браузер это умеет; иначе — подсказка открыть обычную камеру). */
function Scanner() {
  const router = useRouter();
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<'start' | 'on' | 'unsupported' | 'denied'>('start');
  const [found, setFound] = useState('');
  useEffect(() => {
    const BD = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => { detect: (v: HTMLVideoElement) => Promise<{ rawValue: string }[]> } }).BarcodeDetector;
    if (!BD || !navigator.mediaDevices?.getUserMedia) { setState('unsupported'); return; }
    let stream: MediaStream | null = null, stop = false, t: ReturnType<typeof setTimeout> | undefined;
    const det = new BD({ formats: ['qr_code'] });
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        if (stop) return;
        const v = video.current!; v.srcObject = stream; await v.play(); setState('on');
        const tick = async () => {
          if (stop) return;
          try {
            const codes = await det.detect(v);
            const raw = codes[0]?.rawValue;
            if (raw) {
              const u = new URL(raw, location.href);
              if (u.origin === location.origin) { setFound('QR-код прочитан — открываю…'); stop = true; if (u.pathname === '/link') location.hash = u.hash; else router.push(u.pathname + u.search + u.hash); return; }
              setFound('Это QR-код не с нашего сайта');
            }
          } catch { /* кадр не готов */ }
          t = setTimeout(tick, 250);
        };
        tick();
      } catch { setState('denied'); }
    })();
    return () => { stop = true; clearTimeout(t); stream?.getTracks().forEach((x) => x.stop()); };
  }, [router]);
  return (
    <Box title="Сканировать QR-код">
      <p className="text-sm">Наведите камеру на QR-код на экране компьютера: вход по QR-коду, «Сфотографировать телефоном» или «Открыть на телефоне».</p>
      <video ref={video} className="qr-video" muted playsInline aria-label="Камера" hidden={state !== 'on'} />
      {state === 'start' && <p className="muted" role="status">Включаю камеру…</p>}
      {state === 'unsupported' && <p role="status">Этот браузер не умеет читать QR-коды. Откройте обычную камеру телефона и наведите её на QR-код — ссылка откроется сама.</p>}
      {state === 'denied' && <p className="b-warn" role="status">Нет доступа к камере. Разрешите камеру для сайта или откройте обычную камеру телефона и наведите её на QR-код.</p>}
      {found && <p className="muted text-sm" role="status">{found}</p>}
    </Box>
  );
}

function Box({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="max-w-md mx-auto space-y-3"><h1 className="text-xl font-semibold">{title}</h1><section className="panel p-4 space-y-3">{children}</section></div>;
}
