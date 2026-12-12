'use client';

const VIEWABLE = new Set(['application/pdf', 'image/png', 'image/jpeg']);

/**
 * Документ договора: нажатие открывает файл в браузере — PDF и фото с сервера (NAS), остальные (Word, Excel) —
 * через Google Drive, если копия там есть; иначе файл скачивается. Рядом — «скачать» и «Google Drive».
 */
export function DocLink({ href, doc }: { href: string; doc: { filename: string; mime: string; driveUrl?: string | null } }) {
  const view = VIEWABLE.has(doc.mime) ? `${href}?view=1` : doc.driveUrl ?? null;
  return (<>
    {view ? <a className="underline" href={view} target="_blank" rel="noreferrer" title="Открыть в браузере">{doc.filename}</a>
      : <a className="underline" href={href} download>{doc.filename}</a>}
    {view && <a className="muted text-xs underline" href={href} download>скачать</a>}
  </>);
}
