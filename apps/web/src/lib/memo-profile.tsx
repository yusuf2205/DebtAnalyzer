'use client';
import { useState } from 'react';
import { api } from '@/lib/api';

export type Profile = { name: string | null; phone: string | null; prefix: string; next: number | null; nextNumber: string | null; complete: boolean; suggestName: string };

/** Мои данные для записок: ФИО и рабочий телефон (поле «Ответственный») и номер, с которого продолжить свою серию. */
export function ProfileForm({ p, onSaved, compact }: { p: Profile; onSaved: (p: Profile) => void; compact?: boolean }) {
  const [name, setName] = useState(p.name ?? p.suggestName ?? '');
  const [phone, setPhone] = useState(p.phone ?? '');
  const [start, setStart] = useState(p.nextNumber ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setError('');
    try {
      const body: Record<string, string> = { name, phone };
      if (start.trim() !== (p.nextNumber ?? '')) body.start = start;
      onSaved(await api<Profile>('PUT', '/memos/profile', body));
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="panel p-3 space-y-2 text-sm">
      {compact && <p><b>Перед первой запиской — ваши данные</b> <span className="muted">(спрашиваются один раз, потом меняются в «Мои данные»)</span></p>}
      <label className="block space-y-1"><span className="muted text-xs">ФИО для поля «Ответственный»</span><input className="input w-full" aria-label="ФИО для записок" value={name} onChange={(e) => setName(e.target.value)} placeholder="Адилов Юсуф" /></label>
      <label className="block space-y-1"><span className="muted text-xs">Рабочий телефон</span><input className="input w-full" aria-label="Рабочий телефон" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+998 90 123 45 67" inputMode="tel" /></label>
      <label className="block space-y-1"><span className="muted text-xs">Номер следующей записки (дальше — по порядку)</span><input className="input w-full" aria-label="Номер следующей записки" value={start} onChange={(e) => setStart(e.target.value)} placeholder="CO-3081" /></label>
      {error && <p role="alert" className="b-err">{error}</p>}
      <button className="btn btn-primary" disabled={busy || !name.trim() || !phone.trim() || !start.trim()} onClick={save}>Сохранить</button>
    </div>
  );
}

