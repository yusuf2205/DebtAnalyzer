'use client';
import { useEffect, useRef } from 'react';
import { Logo } from './logo';

export const SPLASH_KEY = 'pf-splash-v1';

/**
 * Скрипт в <head>, выполняется до первой отрисовки: выбирает тему (чтобы заставка не мигала чужим цветом)
 * и решает, показывать ли заставку: при каждой загрузке и обновлении страницы (кроме «уменьшения анимаций» в системе).
 */
export const SPLASH_BOOT_SCRIPT = `(function(){var d=document.documentElement;try{var t=localStorage.getItem('pf-theme');if(t==='dark')d.classList.add('dark');else if(t==='light')d.classList.add('light');if(localStorage.getItem('pf-font')==='big')d.classList.add('font-big');var rm=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;d.dataset.splash=(rm||location.pathname.indexOf('/tg')===0)?'off':'on';}catch(e){d.dataset.splash='off';}})();`;

/**
 * Заставка при входе на сайт: знак на весь экран (две «руки» сближаются и смыкаются), затем он поворачивается и
 * «перелетает» в своё место в интерфейсе (боковое меню, шапка телефона или карточка входа) — пользователь видит один и тот же знак.
 * Клик или любая клавиша — пропустить. Размер ограничен (88–260 px), поэтому одинаково выглядит на телефоне и на очень большом экране.
 */
export function Splash() {
  const root = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLDivElement>(null);
  const bg = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const html = document.documentElement;
    if (html.dataset.splash !== 'on') return;
    let cancelled = false, skip = false;

    const finish = () => {
      html.dataset.splash = 'off';
      document.querySelectorAll('[data-logo-slot]').forEach((el) => { el.classList.remove('pf-logo-land'); void (el as SVGElement).getBoundingClientRect(); el.classList.add('pf-logo-land'); });
    };
    const findSlot = () => {
      for (const el of Array.from(document.querySelectorAll<SVGElement>('[data-logo-slot]'))) {
        const r = el.getBoundingClientRect();
        if (r.width > 4 && r.height > 4) return r;
      }
      return null;
    };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    (async () => {
      await sleep(Math.max(0, 1700 - performance.now()));          // анимация смыкания (1 с) + короткая пауза «в полном виде»
      let slot = findSlot();
      const t0 = performance.now();
      while (!slot && !skip && performance.now() - t0 < 2500) { await sleep(60); slot = findSlot(); } // интерфейс ещё грузится
      if (cancelled) return;
      const m = mark.current, b = bg.current, r = root.current;
      if (!m || !b || !r) return;
      if (slot && !skip) {
        const from = m.getBoundingClientRect();
        const dx = slot.left + slot.width / 2 - (from.left + from.width / 2);
        const dy = slot.top + slot.height / 2 - (from.top + from.height / 2);
        const scale = slot.width / from.width;
        b.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 650, delay: 250, fill: 'forwards', easing: 'ease-out' });
        // поворот на 180° безопасен: знак симметричен, в конце он неотличим от исходного
        await m.animate([{ transform: 'none' }, { transform: `translate(${dx}px, ${dy}px) rotate(180deg) scale(${scale})` }], { duration: 950, easing: 'cubic-bezier(.7, 0, .2, 1)', fill: 'forwards' }).finished.catch(() => {});
      } else {
        await r.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 350, fill: 'forwards' }).finished.catch(() => {});
      }
      if (!cancelled) finish();
    })();

    const onSkip = () => { skip = true; };
    const el = root.current;
    el?.addEventListener('pointerdown', onSkip);
    window.addEventListener('keydown', onSkip, { once: true });
    return () => { cancelled = true; el?.removeEventListener('pointerdown', onSkip); window.removeEventListener('keydown', onSkip); };
  }, []);

  return (
    <div ref={root} className="pf-splash" aria-hidden="true">
      <div ref={bg} className="pf-splash-bg" />
      <div ref={mark} className="pf-splash-mark"><Logo variant="intro" size="var(--splash-size)" title="" /></div>
    </div>
  );
}
