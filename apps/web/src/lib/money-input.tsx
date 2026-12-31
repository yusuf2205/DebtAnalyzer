'use client';
import { useLayoutEffect, useRef, type InputHTMLAttributes } from 'react';

/** «5488000.5» → «5 488 000,5»: разряды через пробел, дробная часть после запятой; знак (+/−) сохраняется. */
export function fmtMoneyInput(raw: string): string {
  if (!raw) return '';
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(raw);
  if (!m) return raw;
  const [, sign, int, frac] = m;
  return `${sign === '-' ? '−' : sign}${int!.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}${frac !== undefined ? `,${frac}` : ''}`;
}

/** Что ввёл человек («5 488 000,50», «−5 000 000») → число для сервера («5488000.50», «-5000000»). */
export function parseMoneyInput(text: string, signed = false): string {
  let s = text.replace(/[\s\u00a0\u202f]/g, '').replace(/[−–—]/g, '-').replace(/,/g, '.');
  const sign = signed && /^[+-]/.test(s) ? s[0]! : '';
  s = s.replace(/[^\d.]/g, '');
  const dot = s.indexOf('.');
  if (dot >= 0) s = `${s.slice(0, dot)}.${s.slice(dot + 1).replace(/\./g, '').slice(0, 2)}`;
  return sign + s;
}

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> & {
  value: string;
  onChange: (raw: string) => void;
  /** Можно ввести знак: «+20 000 000» или «−5 000 000» (изменение суммы) */
  signed?: boolean;
};

/**
 * Поле суммы: показывает «5 488 000» (разряды через пробел), а наружу отдаёт «5488000» — как ждёт сервер.
 * Курсор остаётся на месте при правке в середине числа.
 */
export function MoneyInput({ value, onChange, signed, className, ...rest }: Props) {
  const ref = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);   // сколько значащих символов (цифр, запятая, знак) было слева от курсора
  const typed = useRef<string | null>(null);   // последнее значение, введённое здесь (его показываем как есть)
  // Пришло извне («5488000.00» из файла или с сервера) — без лишних «,00»: «5 488 000»
  const shown = fmtMoneyInput(value === typed.current ? value : value.replace(/\.0+$/, ''));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || caret.current === null || document.activeElement !== el) return;
    let left = caret.current, pos = 0;
    while (pos < shown.length && left > 0) { if (!/\s/.test(shown[pos]!)) left--; pos++; }
    el.setSelectionRange(pos, pos);
    caret.current = null;
  }, [shown]);
  return (
    <input {...rest} ref={ref} type="text" inputMode="decimal" autoComplete="off" className={`${className ?? 'input'} tabular-nums`} value={shown}
      onChange={(e) => {
        const t = e.target.value, at = e.target.selectionStart ?? t.length;
        caret.current = t.slice(0, at).replace(/[\s\u00a0\u202f]/g, '').length;
        typed.current = parseMoneyInput(t, signed);
        onChange(typed.current);
      }} />
  );
}
