'use client';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, money } from '@/lib/api';
import { ProfileForm, type Profile } from '@/lib/memo-profile';
import { Modal } from '@/lib/ui';

type Option = { key: 'term' | 'rest'; label: string; percent: string; amount: string; recommended: boolean };
type Suggest = { contract: { id: string; number: string | null; currency: string; project: string | null }; remaining: string; pending: string; options: Option[]; reason: string };
type Line = { id: string; number: string | null; currency: string; debt: string; on: boolean; s: Suggest | null; choice: string; custom: string; error?: string };
type Made = { id: string; number: string; viewUrl: string; failed: string[] };

/**
 * Служебная записка на оплату прямо из карточки контрагента: отмечаются договоры с долгом и сумма по каждому
 * (по графику, остаток или своя) — создаётся одна записка (первый договор — основной, остальные — строками),
 * по каждой строке — заявка на оплату. Сразу открывается готовая записка (PDF) с кнопкой «Печать».
 */
export function SupplierMemo({ supplier, contracts, onClose }: { supplier: string; contracts: { id: string; number: string | null; currency: string; debt: string }[]; onClose: () => void }) {
  const [lines, setLines] = useState<Line[]>(() => contracts.map((c) => ({ ...c, on: true, s: null, choice: '', custom: '' })));
  const [profile, setProfile] = useState<Profile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState<Made | null>(null);

  useEffect(() => { api<Profile>('GET', '/memos/profile').then(setProfile).catch((e) => setError(e.message)); }, []);
  useEffect(() => {
    contracts.forEach((c) => api<Suggest>('GET', `/memos/suggest?contractId=${c.id}`)
      .then((s) => setLines((ls) => ls.map((l) => (l.id === c.id ? { ...l, s, choice: (s.options.find((o) => o.recommended) ?? s.options[0])?.key ?? 'custom' } : l))))
      .catch((e) => setLines((ls) => ls.map((l) => (l.id === c.id ? { ...l, on: false, error: (e as Error).message } : l)))));
  }, [contracts]);

  const set = (id: string, p: Partial<Line>) => setLines((ls) => ls.map((l) => (l.id === id ? { ...l, ...p } : l)));
  const chosen = lines.filter((l) => l.on && l.s && Number(l.s.remaining) > 0);
  const ready = chosen.length > 0 && chosen.every((l) => l.choice !== 'custom' || l.custom.trim()) && !!profile?.complete;
  const amountOf = (l: Line) => (l.choice === 'custom' ? l.custom.trim() : l.s?.options.find((o) => o.key === l.choice)?.amount ?? '');

  const create = async () => {
    setBusy(true); setError('');
    let memo: { id: string; number: string; viewUrl: string } | null = null;
    const failed: string[] = [];
    for (const l of chosen) {
      const body: Record<string, string> = { contractId: l.id, ...(l.choice === 'custom' ? { custom: l.custom.trim() } : { option: l.choice }), ...(memo ? { appendTo: memo.id } : {}) };
      try {
        const r: { id: string; number: string; viewUrl: string } = await api('POST', '/memos', body);
        memo ??= { id: r.id, number: r.number, viewUrl: r.viewUrl };
      } catch (e) {
        if (e instanceof ApiError && e.code === 'MEMO_PROFILE_REQUIRED') { setProfile((p) => (p ? { ...p, complete: false } : p)); setBusy(false); return; }
        failed.push(`№${l.number ?? '—'}: ${(e as Error).message}`);
      }
    }
    setBusy(false);
    if (memo) setMade({ ...memo, failed }); else setError(failed.join('\n') || 'Записка не создана');
  };

  if (made) return <MemoPrint memo={made} onClose={onClose} />;
  return (
    <Modal title={`Служебная записка на оплату — ${supplier}`} onClose={onClose} wide>
      <div className="space-y-3 text-sm">
        {profile && !profile.complete && <ProfileForm compact p={profile} onSaved={setProfile} />}
        {profile?.complete && <p className="muted">Записка {profile.nextNumber} · Ответственный: {profile.name}, {profile.phone}. По каждому договору создастся заявка на оплату.</p>}
        {!lines.length && <p className="muted">У контрагента нет договоров с долгом.</p>}
        <ul className="space-y-2" aria-label="Договоры для записки">{lines.map((l) => (
          <li key={l.id} className="panel p-3 space-y-2" style={{ opacity: l.on ? 1 : 0.6 }}>
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" className="mt-1" style={{ accentColor: 'var(--accent)', width: 16, height: 16 }} checked={l.on} disabled={!l.s} aria-label={`В записку: договор ${l.number ?? ''}`} onChange={(e) => set(l.id, { on: e.target.checked })} />
              <span className="flex-1 min-w-0"><b className="block">{l.number ?? 'без номера'}</b>
                <span className="muted text-xs">Долг {money(l.debt)} {l.currency}{l.s && Number(l.s.pending) > 0 ? ` · уже в заявках ${money(l.s.pending)}` : ''}</span></span>
            </label>
            {l.error && <p className="b-err text-xs">{l.error}</p>}
            {!l.s && !l.error && <p className="muted text-xs">Загрузка…</p>}
            {l.s && Number(l.s.remaining) <= 0 && <p className="b-warn text-xs">Остатка к оплате нет — всё уже в заявках.</p>}
            {l.s && l.on && Number(l.s.remaining) > 0 && (
              <div className="flex gap-2 flex-wrap items-center pl-6">
                <select className="input" aria-label={`Сумма по договору ${l.number ?? ''}`} value={l.choice} onChange={(e) => set(l.id, { choice: e.target.value })}>
                  {l.s.options.map((o) => <option key={o.key} value={o.key}>{o.label}: {Number(o.percent)} % — {money(o.amount)} {l.currency}</option>)}
                  <option value="custom">Свой процент или сумма…</option>
                </select>
                {l.choice === 'custom' && <input className="input w-48" aria-label={`Своя сумма по договору ${l.number ?? ''}`} placeholder="30% или 15 000 000" value={l.custom} onChange={(e) => set(l.id, { custom: e.target.value })} />}
                {l.choice !== 'custom' && <b className="tabular-nums">{money(amountOf(l))} {l.currency}</b>}
              </div>)}
          </li>))}</ul>
        {error && <p role="alert" className="b-err whitespace-pre-line">{error}</p>}
        <div className="flex justify-end gap-2">
          <button className="btn" onClick={onClose}>Отмена</button>
          <button className="btn btn-primary" disabled={!ready || busy} onClick={create}>{busy ? 'Создаётся…' : `Создать записку (${chosen.length}) и открыть для печати`}</button>
        </div>
      </div>
    </Modal>
  );
}

/** Готовая записка: PDF прямо в окне и печать на принтере (3 экземпляра на листе A4 — как в бланке). */
export function MemoPrint({ memo, onClose }: { memo: { id: string; number: string; failed?: string[] }; onClose: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState('');
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let u: string | null = null;
    fetch(`/api/memos/${memo.id}/pdf`, { credentials: 'same-origin' })
      .then(async (r) => { if (!r.ok) throw new Error(`Не удалось открыть записку (${r.status})`); u = URL.createObjectURL(await r.blob()); setUrl(u); })
      .catch((e) => setError((e as Error).message));
    return () => { if (u) URL.revokeObjectURL(u); };
  }, [memo.id]);
  const print = () => {
    const w = frame.current?.contentWindow;
    try { w?.focus(); w?.print(); } catch { if (url) window.open(url, '_blank'); }   // браузер без печати во фрейме — PDF в новой вкладке
  };
  return (
    <Modal title={`Служебная записка ${memo.number}`} onClose={onClose} wide="xl">
      <div className="space-y-3 text-sm">
        <p className="b-ok" role="status">Записка {memo.number} создана, заявки на оплату отправлены на согласование.</p>
        {memo.failed && memo.failed.length > 0 && <p className="b-warn whitespace-pre-line">Не вошли в записку:{'\n'}{memo.failed.join('\n')}</p>}
        {error && <p role="alert" className="b-err">{error}</p>}
        {!url && !error && <p className="muted">Загрузка…</p>}
        {url && <iframe ref={frame} src={`${url}#view=FitH`} title={`Записка ${memo.number}`} className="w-full rounded" style={{ height: '62vh', border: '1px solid var(--border)', background: '#fff' }} />}
        <div className="flex justify-end gap-2 flex-wrap">
          {url && <a className="btn" href={url} target="_blank" rel="noreferrer">Открыть PDF</a>}
          <button className="btn" onClick={onClose}>Готово</button>
          <button className="btn btn-primary" disabled={!url} onClick={print}>🖨 Печать</button>
        </div>
      </div>
    </Modal>
  );
}
