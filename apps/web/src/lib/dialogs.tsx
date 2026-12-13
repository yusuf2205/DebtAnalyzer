'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * Окна подтверждения, сообщения и ввода в стиле приложения (вместо confirm/alert/prompt браузера).
 * Вызываются как обычные функции и возвращают Promise: `if (!(await confirmDialog('Удалить?'))) return;`.
 * Текст: первая строка — заголовок, дальше абзацы (пустая строка между ними), «• » — пункт списка,
 * абзац «Важно: …» — выделенная плашка. Окно само выбирает тон (удаление/отмена — красный) и подпись кнопки.
 */
export type DialogTone = 'danger' | 'warn' | 'info';
export interface DialogOptions {
  title?: string;
  okLabel?: string;
  cancelLabel?: string;
  tone?: DialogTone;
  /** Для ввода: значение по умолчанию и подсказка */
  defaultValue?: string;
  placeholder?: string;
}
type Kind = 'confirm' | 'alert' | 'prompt';
interface Req { id: number; kind: Kind; message: string; opts: DialogOptions; resolve: (v: any) => void }

let seq = 0;
const queue: Req[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
function open<T>(kind: Kind, message: string, opts: DialogOptions = {}): Promise<T> {
  // Без окна приложения (например, страница ещё не смонтирована) — стандартное окно браузера
  if (!listeners.size && typeof window !== 'undefined') {
    if (kind === 'confirm') return Promise.resolve(window.confirm(message) as T);
    if (kind === 'prompt') return Promise.resolve(window.prompt(message, opts.defaultValue ?? '') as T);
    window.alert(message); return Promise.resolve(undefined as T);
  }
  return new Promise<T>((resolve) => { queue.push({ id: ++seq, kind, message, opts, resolve }); emit(); });
}
export const confirmDialog = (message: string, opts?: DialogOptions) => open<boolean>('confirm', message, opts);
export const alertDialog = (message: string, opts?: DialogOptions) => open<void>('alert', message, opts);
export const promptDialog = (message: string, defaultValue?: string, opts?: DialogOptions) => open<string | null>('prompt', message, { ...opts, defaultValue: defaultValue ?? opts?.defaultValue });

const VERBS = ['Удалить', 'Отменить', 'Отключить', 'Отвязать', 'Архивировать', 'Объединить', 'Создать', 'Записать', 'Подтвердить', 'Закрыть', 'Открыть', 'Выдать', 'Вернуть', 'Загрузить', 'Обновить', 'Принять', 'Отклонить'];
const DANGER = /^(удалить|отменить|отключить|отвязать|отклонить)|безвозвратн/i;
const WARN = /^(архивировать|закрыть|объединить|выдать|вернуть)|не удалось|нельзя/i;

/** «Заголовок?\n\nАбзац» → заголовок и абзацы; заголовок — первая фраза первой строки. */
function split(message: string, title?: string) {
  const blocks = message.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  if (title) return { title, paras: blocks };
  const first = blocks.shift() ?? '';
  const lines = first.split('\n');
  let head = lines.shift()!.trim();
  const rest = lines.join('\n').trim();
  // Длинная первая строка: заголовок — до первого «?»/«.», остальное — в текст
  const m = head.length > 70 ? /^(.{12,90}?[?.!])\s+(.+)$/s.exec(head) : null;
  const extra: string[] = [];
  if (m) { head = m[1]!; extra.push(m[2]!); }
  if (rest) extra.push(rest);
  return { title: head, paras: [...extra, ...blocks] };
}

function Body({ paras }: { paras: string[] }) {
  return (
    <div className="dlg-body">
      {paras.map((p, i) => {
        const lines = p.split('\n');
        const bullets = lines.filter((l) => /^\s*[•\-–]\s/.test(l));
        if (/^важно[:!]/i.test(p)) return <p key={i} className="dlg-note"><strong>Важно:</strong> {p.replace(/^важно[:!]\s*/i, '')}</p>;
        if (bullets.length && bullets.length === lines.length - (lines[0] && !/^\s*[•\-–]\s/.test(lines[0]) ? 1 : 0)) {
          const lead = /^\s*[•\-–]\s/.test(lines[0]!) ? null : lines[0];
          return <div key={i}>{lead && <p>{lead}</p>}<ul className="dlg-list">{bullets.map((b, j) => <li key={j}>{b.replace(/^\s*[•\-–]\s/, '')}</li>)}</ul></div>;
        }
        // «Вместе с ним удалятся — A; B» — список того, что затронет действие
        const also = /^(.*?)\s+[—-]\s+(.+;.+)$/.exec(p);
        if (also) return <div key={i}><p>{also[1]}</p><ul className="dlg-list">{also[2]!.replace(/\.$/, '').split(/;\s*/).map((x, j) => <li key={j}>{x}</li>)}</ul></div>;
        return <p key={i} style={{ whiteSpace: 'pre-line' }}>{p}</p>;
      })}
    </div>
  );
}

const ICONS: Record<DialogTone, ReactNode> = {
  danger: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />,
  warn: <><path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4M12 17h.01" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6M12 17h.01" /></>,
};

function Dialog({ req, onDone }: { req: Req; onDone: (v: any) => void }) {
  const { kind, message, opts } = req;
  const { title, paras } = split(message, opts.title);
  const tone: DialogTone = opts.tone ?? (kind === 'alert' ? (WARN.test(message) ? 'warn' : 'info') : DANGER.test(title) ? 'danger' : WARN.test(title) ? 'warn' : 'info');
  const verb = VERBS.find((v) => title.startsWith(v));
  const ok = opts.okLabel ?? (kind === 'alert' ? 'Понятно' : kind === 'prompt' ? 'Готово' : verb === 'Архивировать' ? 'В архив' : verb ?? 'Да');
  const [value, setValue] = useState(opts.defaultValue ?? '');
  const [leaving, setLeaving] = useState(false);
  const okRef = useRef<HTMLButtonElement>(null), cancelRef = useRef<HTMLButtonElement>(null), inputRef = useRef<HTMLInputElement>(null);
  const close = (v: any) => { if (leaving) return; setLeaving(true); setTimeout(() => onDone(v), 140); };
  const cancelValue = kind === 'confirm' ? false : kind === 'prompt' ? null : undefined;
  const accept = () => close(kind === 'confirm' ? true : kind === 'prompt' ? value : undefined);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    // Опасное действие — фокус на «Отмена», чтобы Enter не удалил случайно
    (kind === 'prompt' ? inputRef.current : tone === 'danger' && kind === 'confirm' ? cancelRef.current : okRef.current)?.focus();
    return () => prev?.focus?.();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); close(cancelValue); }
    if (e.key === 'Tab') {   // фокус не уходит за пределы окна
      const f = [inputRef.current, cancelRef.current, okRef.current].filter(Boolean) as HTMLElement[];
      const i = f.indexOf(document.activeElement as HTMLElement);
      e.preventDefault(); f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length]?.focus();
    }
  };
  return (
    <div className={`dlg-backdrop${leaving ? ' out' : ''}`} onMouseDown={(e) => e.target === e.currentTarget && close(cancelValue)} onKeyDown={onKey}>
      <div role={kind === 'alert' ? 'alertdialog' : 'dialog'} aria-modal="true" aria-labelledby={`dlg-t-${req.id}`} className={`dlg dlg-${tone}`}>
        <div className="dlg-head">
          <span className="dlg-icon" aria-hidden><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{ICONS[tone]}</svg></span>
          <h2 id={`dlg-t-${req.id}`} className="dlg-title">{title}</h2>
        </div>
        {paras.length > 0 && <Body paras={paras} />}
        {kind === 'prompt' && (
          <input ref={inputRef} className="input w-full dlg-input" value={value} placeholder={opts.placeholder} onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); accept(); } }} />
        )}
        <div className="dlg-actions">
          {kind !== 'alert' && <button ref={cancelRef} type="button" className="btn" onClick={() => close(cancelValue)}>{opts.cancelLabel ?? 'Отмена'}</button>}
          <button ref={okRef} type="button" className={`btn ${tone === 'danger' && kind === 'confirm' ? 'btn-danger' : 'btn-primary'}`} onClick={accept}>{ok}</button>
        </div>
      </div>
    </div>
  );
}

/** Место для окон: один раз в корневом макете. Окна показываются по очереди. */
export function DialogHost() {
  const [, force] = useState(0);
  useEffect(() => { const l = () => force((n) => n + 1); listeners.add(l); return () => { listeners.delete(l); }; }, []);
  const cur = queue[0];
  if (!cur) return null;
  return <Dialog key={cur.id} req={cur} onDone={(v) => { queue.shift(); cur.resolve(v); emit(); }} />;
}
