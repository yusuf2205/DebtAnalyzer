'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { ChangeRow, type SheetChange } from '@/lib/sheet-changes';
import { useSession } from '@/lib/session';

export default function SheetChangesPage() {
  const { can } = useSession();
  const [items, setItems] = useState<SheetChange[] | null>(null);
  const [unseen, setUnseen] = useState(0);
  const [only, setOnly] = useState(true);
  const [error, setError] = useState('');
  const load = useCallback(() => api<{ items: SheetChange[]; unseen: number }>('GET', `/sheet-sync/changes?limit=300${only ? '&unseen=1' : ''}`).then((r) => { setItems(r.items); setUnseen(r.unseen); setError(''); }).catch((e) => setError(e.message)), [only]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load, 5000);
  if (!can('sheets.changes')) return <p role="alert" className="b-err">Недостаточно прав: изменения из Google Sheets видит только суперадмин и те, кому выдано право.</p>;

  return (
    <div className="space-y-4 max-w-4xl">
      <div><h1 className="text-xl font-semibold">Изменения из Google Sheets</h1>
        <p className="muted">Что изменили в таблице: поле, договор, строка, было и стало. Страница обновляется сама. Ошибочную правку из таблицы можно «Вернуть как было», договор удалённой строки — отправить «В архив». Видна суперадмину и тем, кому выдано право «Видеть изменения из Google Sheets» (раздел «Роли и права»).</p></div>
      {error && <p role="alert" className="b-err">{error}</p>}
      <div className="flex gap-2 flex-wrap items-center">
        <button className={`chip ${only ? 'chip-on' : ''}`} aria-pressed={only} onClick={() => setOnly(true)}>Новые{unseen ? ` (${unseen})` : ''}</button>
        <button className={`chip ${!only ? 'chip-on' : ''}`} aria-pressed={!only} onClick={() => setOnly(false)}>Все</button>
        {unseen > 0 && <button className="btn ml-auto" onClick={() => api('POST', '/sheet-sync/changes/seen', { all: true }).then(load)}>Отметить все просмотренными</button>}
      </div>
      <section className="panel p-4">
        {!items ? <p className="muted">Загрузка…</p> : items.length === 0 ? <p className="muted">{only ? 'Новых изменений из таблицы нет.' : 'Изменений из таблицы пока не было.'}</p> : <ul>{items.map((c) => <ChangeRow key={c.id} c={c} showContract onDone={load} />)}</ul>}
      </section>
    </div>
  );
}
