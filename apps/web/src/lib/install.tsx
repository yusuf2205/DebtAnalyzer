'use client';
import { useEffect, useState } from 'react';
import { Icon } from './icons';
import { Modal } from './ui';

type PromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };

// Браузер присылает событие один раз и рано — ловим его сразу при загрузке модуля, а не когда смонтируется кнопка.
let deferred: PromptEvent | null = null;
const listeners = new Set<() => void>();
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e as PromptEvent; listeners.forEach((f) => f()); });
  window.addEventListener('appinstalled', () => { deferred = null; listeners.forEach((f) => f()); });
}

const standalone = () => typeof window !== 'undefined' && (window.matchMedia?.('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true);
const isIos = () => typeof navigator !== 'undefined' && /iphone|ipad|ipod/i.test(navigator.userAgent) || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/**
 * «Установить приложение»: значок на главном экране телефона / в меню «Пуск», открывается без адресной строки.
 * Chrome, Edge, Android — системное окно установки; iPhone/iPad — короткая инструкция (Safari не даёт установить кнопкой).
 * Уже установленное приложение кнопку не показывает.
 */
export function InstallButton() {
  const [, force] = useState(0);
  const [help, setHelp] = useState(false);
  const [installed, setInstalled] = useState(true);   // до проверки на клиенте не показываем (без мигания при серверной отрисовке)
  useEffect(() => {
    setInstalled(standalone());
    const f = () => force((x) => x + 1);
    listeners.add(f);
    return () => { listeners.delete(f); };
  }, []);
  if (installed) return null;
  const click = async () => {
    if (deferred) {
      const e = deferred; deferred = null;
      await e.prompt();
      const r = await e.userChoice.catch(() => null);
      if (r?.outcome === 'accepted') setInstalled(true);
      force((x) => x + 1);
    } else setHelp(true);
  };
  return (
    <>
      <button className="btn whitespace-nowrap" title="Установить приложение" onClick={click}><Icon name="download" size={16} /><span className="nl-label">Установить приложение</span></button>
      {help && (
        <Modal title="Установить приложение" onClose={() => setHelp(false)}>
          {isIos() ? (
            <ol className="list-decimal pl-5 space-y-1 text-sm">
              <li>Откройте сайт в <b>Safari</b>.</li>
              <li>Нажмите <b>«Поделиться»</b> (квадрат со стрелкой вверх) внизу экрана.</li>
              <li>Выберите <b>«На экран „Домой“»</b> → <b>«Добавить»</b>.</li>
            </ol>
          ) : (
            <ol className="list-decimal pl-5 space-y-1 text-sm">
              <li><b>Chrome / Edge на компьютере:</b> значок установки в адресной строке справа (монитор со стрелкой) или меню ⋮ → «Установить Procurement Finance».</li>
              <li><b>Android:</b> меню ⋮ → «Установить приложение» или «Добавить на главный экран».</li>
              <li><b>Firefox</b> установку не поддерживает — откройте сайт в Chrome или Edge.</li>
            </ol>
          )}
          <p className="text-xs muted mt-3">После установки приложение открывается со своего значка, без адресной строки, и помнит вход так же, как браузер.</p>
        </Modal>)}
    </>
  );
}
