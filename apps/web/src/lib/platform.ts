// Приложения для компьютера собирает GitHub Actions (.github/workflows/apps.yml) в релиз «apps»; APK лежит на этом сайте.
export const RELEASE = 'https://github.com/yusuf2205/DebtAnalyzer/releases/download/apps';
export type Os = 'android' | 'ios' | 'windows' | 'linux' | 'mac' | 'other';

export function detectOs(): Os {
  if (typeof navigator === 'undefined') return 'other';
  const ua = navigator.userAgent;
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  if (/windows/i.test(ua)) return 'windows';
  if (/macintosh|mac os x/i.test(ua)) return 'mac';
  if (/linux|x11/i.test(ua)) return 'linux';
  return 'other';
}

/** Установочный файл для устройства: Android — APK, Windows — установщик, Linux — AppImage (любой дистрибутив). */
export const INSTALLER: Partial<Record<Os, { url: string; label: string; steps: string[] }>> = {
  android: {
    url: '/downloads/ProcurementFinance.apk', label: 'Android (APK)',
    steps: ['Откройте скачанный файл из уведомления или папки «Загрузки».', 'Если телефон спросит — разрешите установку из этого источника.', 'Нажмите «Установить» и откройте Procurement Finance со значка.'],
  },
  windows: {
    url: `${RELEASE}/ProcurementFinance-Setup.exe`, label: 'Windows',
    steps: ['Откройте скачанный ProcurementFinance-Setup.exe — установка займёт несколько секунд.', 'Если появится «Система Windows защитила ваш компьютер» — «Подробнее» → «Выполнить в любом случае».', 'Приложение откроется само; ярлык — на рабочем столе и в «Пуске».'],
  },
  linux: {
    url: `${RELEASE}/ProcurementFinance.AppImage`, label: 'Linux (AppImage)',
    steps: ['Сделайте файл исполняемым: chmod +x ProcurementFinance.AppImage', 'Запустите его двойным щелчком или из терминала.'],
  },
};

/** Начинает скачивание установщика (без перехода со страницы). */
export function startDownload(url: string) {
  const a = document.createElement('a');
  a.href = url; a.rel = 'noopener';
  // Свой файл (APK) — скачивание на месте; файл с GitHub (другой адрес) — в новой вкладке, чтобы не уйти из системы
  if (url.startsWith('/')) a.download = ''; else a.target = '_blank';
  document.body.appendChild(a); a.click(); a.remove();
}
