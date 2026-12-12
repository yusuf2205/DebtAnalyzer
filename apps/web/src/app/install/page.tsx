'use client';
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from '@/lib/icons';
import { Logo } from '@/lib/logo';

import { detectOs as detect, INSTALLER, RELEASE, startDownload, type Os } from '@/lib/platform';

function Card({ id, title, sub, current, children }: { id: Os; title: string; sub: string; current: boolean; children: ReactNode }) {
  return (
    <section id={id} className="panel p-5 space-y-3" aria-label={title} style={current ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 2px var(--accent-soft)' } : undefined}>
      <div className="flex items-baseline justify-between gap-2 flex-wrap">
        <h2 className="font-semibold text-lg">{title}</h2>
        {current && <span className="badge b-ok">ваше устройство</span>}
      </div>
      <p className="muted text-sm">{sub}</p>
      {children}
    </section>
  );
}

/** «Установить приложение»: Android (APK), iPhone (на экран «Домой»), Windows, Linux. Открывается без входа. */
export default function InstallPage() {
  const [os, setOs] = useState<Os>('other');
  const [started, setStarted] = useState(false);
  useEffect(() => {
    const d = detect(); setOs(d);
    // Ссылка «/install?auto=1» (из кнопки в приложении) — скачивание начинается сразу
    if (new URLSearchParams(location.search).get('auto') === '1' && INSTALLER[d]) { startDownload(INSTALLER[d]!.url); setStarted(true); }
  }, []);
  const order: Os[] = ['android', 'ios', 'windows', 'linux'];
  const sorted = [...order].sort((a, b) => Number(b === os) - Number(a === os));

  const cards: Record<string, ReactNode> = {
    android: (
      <Card key="android" id="android" title="Android" sub="Телефоны и планшеты с Android 6 и новее. Работает через Chrome — вход, PDF и Excel как в браузере." current={os === 'android'}>
        <a className="btn btn-primary" href="/downloads/ProcurementFinance.apk" download><Icon name="download" size={16} /> Скачать для Android (APK)</a>
        <ol className="list-decimal pl-5 space-y-1 text-sm">
          <li>Скачайте файл и откройте его из уведомления или папки «Загрузки».</li>
          <li>Если телефон спросит — разрешите установку из этого источника («Настройки» → «Разрешить из этого источника»).</li>
          <li>Нажмите «Установить» и откройте <b>Procurement Finance</b> со значка.</li>
        </ol>
      </Card>),
    ios: (
      <Card key="ios" id="ios" title="iPhone и iPad" sub="Apple разрешает ставить приложения только из App Store, поэтому на iPhone приложение добавляется на экран «Домой» из Safari. Работает так же: свой значок, без адресной строки." current={os === 'ios'}>
        <ol className="list-decimal pl-5 space-y-1 text-sm">
          <li>Откройте <b>finance.toppro.uz</b> в <b>Safari</b> (не в Telegram и не в Chrome).</li>
          <li>Нажмите <b>«Поделиться»</b> — квадрат со стрелкой вверх внизу экрана.</li>
          <li>Прокрутите и выберите <b>«На экран „Домой“»</b> → <b>«Добавить»</b>.</li>
        </ol>
      </Card>),
    windows: (
      <Card key="windows" id="windows" title="Windows" sub="Windows 10 и 11, 64-бит. Установка без прав администратора, ярлык на рабочем столе и в «Пуске»." current={os === 'windows'}>
        <a className="btn btn-primary" href={`${RELEASE}/ProcurementFinance-Setup.exe`}><Icon name="download" size={16} /> Скачать для Windows</a>
        <p className="text-sm muted">Если Windows покажет «Система Windows защитила ваш компьютер» — нажмите <b>«Подробнее»</b> → <b>«Выполнить в любом случае»</b>: приложение пока не подписано платным сертификатом.</p>
      </Card>),
    linux: (
      <Card key="linux" id="linux" title="Linux" sub="64-бит. AppImage работает в любом дистрибутиве; .deb — для Ubuntu, Debian, Mint." current={os === 'linux'}>
        <div className="flex gap-2 flex-wrap">
          <a className="btn btn-primary" href={`${RELEASE}/ProcurementFinance.AppImage`}><Icon name="download" size={16} /> AppImage</a>
          <a className="btn" href={`${RELEASE}/ProcurementFinance.deb`}><Icon name="download" size={16} /> .deb</a>
        </div>
        <p className="text-sm muted">AppImage: сделайте файл исполняемым (<code>chmod +x ProcurementFinance.AppImage</code>) и запустите. .deb: <code>sudo apt install ./ProcurementFinance.deb</code>.</p>
      </Card>),
  };

  return (
    <main className="min-h-screen p-4 md:p-10" style={{ background: 'radial-gradient(900px 480px at 50% -10%, var(--accent-soft), transparent 70%), var(--bg)' }}>
      <div className="max-w-3xl mx-auto space-y-5">
        <div className="flex items-center gap-3">
          <Logo size="48px" />
          <div><h1 className="text-xl font-semibold">Установить Procurement Finance</h1>
            <p className="muted text-sm">Приложение открывает систему отдельным окном со своим значком. Данные и обновления приходят с сервера — переустанавливать при изменениях не нужно.</p></div>
        </div>
        {INSTALLER[os] && (
          <section className="panel p-5 space-y-2" aria-label="Установка на это устройство" style={{ borderColor: 'var(--accent)' }}>
            <button className="btn btn-primary text-base" style={{ padding: '10px 18px' }} onClick={() => { startDownload(INSTALLER[os]!.url); setStarted(true); }}>
              <Icon name="download" size={18} /> Установить на это устройство — {INSTALLER[os]!.label}</button>
            {started && <><p className="text-sm b-ok">Скачивание началось. Дальше:</p>
              <ol className="list-decimal pl-5 space-y-1 text-sm">{INSTALLER[os]!.steps.map((x) => <li key={x}>{x}</li>)}</ol></>}
          </section>)}
        {os === 'mac' && <p className="panel p-4 text-sm">На Mac откройте сайт в Chrome или Edge → значок установки в адресной строке, или в Safari: «Файл» → «Добавить в Dock».</p>}
        <div className="grid md:grid-cols-2 gap-4">{sorted.map((k) => cards[k])}</div>
        <p className="text-sm"><Link className="underline" href="/login">← Ко входу</Link></p>
      </div>
    </main>
  );
}
