'use client';
import Link from 'next/link';
import { useEffect } from 'react';

/** Ошибка на странице: вместо белого экрана «Application error» — понятное сообщение, меню остаётся, можно повторить. */
export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { console.error(error); }, [error]);
  return (
    <div className="panel p-4 space-y-3 max-w-2xl" role="alert">
      <h1 className="text-lg font-semibold b-err">Страница не открылась из-за ошибки</h1>
      <p className="text-sm">Остальные разделы работают. Попробуйте ещё раз; если ошибка повторяется — пришлите администратору снимок этого сообщения.</p>
      <pre className="text-xs muted whitespace-pre-wrap">{error.message}{error.digest ? `\nКод: ${error.digest}` : ''}</pre>
      <div className="flex gap-2 flex-wrap">
        <button className="btn btn-primary" onClick={() => reset()}>Повторить</button>
        <Link className="btn" href="/dashboard">На главную</Link>
      </div>
    </div>
  );
}
