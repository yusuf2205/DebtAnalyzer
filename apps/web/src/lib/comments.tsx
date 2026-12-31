'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { confirmDialog } from './dialogs';

type Comment = { id: string; text: string; createdAt: string; author: { id: string; name: string }; canDelete: boolean };

/** Комментарии к договору: короткие заметки сотрудников с автором и датой (Ctrl+Enter — отправить). */
export function ContractComments({ contractId }: { contractId: string }) {
  const [items, setItems] = useState<Comment[] | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(() => { api<{ items: Comment[] }>('GET', `/contracts/${contractId}/comments`).then((r) => setItems(r.items)).catch((e) => setError(e.message)); }, [contractId]);
  useEffect(() => { load(); }, [load]);
  const add = async () => {
    if (!text.trim() || busy) return;
    setBusy(true); setError('');
    try { const c = await api<Comment>('POST', `/contracts/${contractId}/comments`, { text }); setItems((l) => [c, ...(l ?? [])]); setText(''); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const remove = async (c: Comment) => {
    if (!await confirmDialog('Удалить комментарий? Запись останется в журнале.')) return;
    try { await api('DELETE', `/contracts/${contractId}/comments/${c.id}`); setItems((l) => (l ?? []).filter((x) => x.id !== c.id)); } catch (e) { setError((e as Error).message); }
  };
  return (
    <section className="panel p-4 space-y-3" aria-label="Комментарии">
      <h2 className="font-semibold">Комментарии {items && <span className="muted font-normal text-sm">({items.length})</span>}</h2>
      <div className="flex gap-2 items-start">
        <textarea className="input flex-1" rows={2} maxLength={2000} placeholder="Например: поставщик просил перенести оплату на 15-е" value={text} aria-label="Новый комментарий"
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void add(); } }} />
        <button className="btn btn-primary" disabled={!text.trim() || busy} onClick={add}>{busy ? '…' : 'Добавить'}</button>
      </div>
      {error && <p role="alert" className="b-err text-sm">{error}</p>}
      {!items ? <p className="muted text-sm">Загрузка…</p> : !items.length ? <p className="muted text-sm">Комментариев пока нет.</p> : (
        <ul className="space-y-2 text-sm">{items.map((c) => (
          <li key={c.id} className="rounded-lg p-2.5" style={{ background: 'var(--panel-2)' }}>
            <div className="flex items-center gap-2 text-xs muted"><b style={{ color: 'var(--text)' }}>{c.author.name}</b><span>{new Date(c.createdAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
              {c.canDelete && <button className="ml-auto underline" onClick={() => remove(c)} aria-label="Удалить комментарий">Удалить</button>}</div>
            <p className="mt-1 whitespace-pre-wrap break-words">{c.text}</p>
          </li>))}
        </ul>)}
    </section>
  );
}
