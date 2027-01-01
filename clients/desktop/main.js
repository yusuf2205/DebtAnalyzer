// Procurement Finance для Windows и Linux: окно приложения с сайтом https://finance.toppro.uz.
// Интерфейс и данные приходят с сервера (сайт сам переходит на новую версию, данные обновляются без перезагрузки).
// Само приложение-окно обновляется в фоне (electron-updater): новая версия скачивается тихо и ставится при закрытии.
// Безопасность: в окне нет доступа к Node.js (contextIsolation + sandbox), открываются только страницы своего сайта,
// остальные ссылки — во внешнем браузере.
const { app, BrowserWindow, Menu, shell, session } = require('electron');
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch { /* запуск из исходников без зависимостей */ }
const path = require('node:path');

const APP_URL = process.env.PF_APP_URL || 'https://finance.toppro.uz';
const ORIGIN = new URL(APP_URL).origin;
const START = `${ORIGIN}/dashboard`;
const isOwn = (url) => { try { return new URL(url).origin === ORIGIN; } catch { return false; } };

// Windows: уведомления сайта показываются от имени приложения (иначе система их не выводит)
if (process.platform === 'win32') app.setAppUserModelId('uz.toppro.finance');

// Второй запуск — показать уже открытое окно
if (!app.requestSingleInstanceLock()) app.quit();

let win = null;

function offline(target) {
  win.loadFile(path.join(__dirname, 'offline.html'), { query: { retry: target || START } });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 380, minHeight: 560,
    title: 'Procurement Finance',
    backgroundColor: '#f7f5ef',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.once('ready-to-show', () => win.show());

  // Свой сайт — в приложении (новое окно для PDF «Печать»); чужие ссылки — во внешнем браузере
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isOwn(url)) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, backgroundColor: '#ffffff', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } } };
    if (/^https?:|^mailto:|^tel:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (isOwn(url) || url.startsWith('file:')) return;
    e.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  // Нет связи с сервером — своя страница с кнопкой «Повторить»
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (isMain && code !== -3 /* ABORTED */ && isOwn(url)) offline(url);
  });

  win.loadURL(START);
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(() => {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Приложение', submenu: [
      { label: 'Обновить', accelerator: 'F5', click: () => win && win.webContents.reload() },
      { label: 'Назад', accelerator: 'Alt+Left', click: () => win && win.webContents.navigationHistory.canGoBack() && win.webContents.navigationHistory.goBack() },
      { type: 'separator' },
      { label: 'Увеличить', accelerator: 'CmdOrCtrl+=', role: 'zoomIn' },
      { label: 'Уменьшить', accelerator: 'CmdOrCtrl+-', role: 'zoomOut' },
      { label: 'Обычный размер', accelerator: 'CmdOrCtrl+0', role: 'resetZoom' },
      { label: 'Во весь экран', accelerator: 'F11', role: 'togglefullscreen' },
      { type: 'separator' },
      { label: 'Выход', role: 'quit' },
    ] },
    { label: 'Правка', submenu: [{ role: 'undo', label: 'Отменить' }, { role: 'redo', label: 'Повторить' }, { type: 'separator' }, { role: 'cut', label: 'Вырезать' }, { role: 'copy', label: 'Копировать' }, { role: 'paste', label: 'Вставить' }, { role: 'selectAll', label: 'Выделить всё' }] },
  ]));

  // Разрешения сайту: только уведомления и буфер обмена; камера, микрофон, геопозиция и прочее — запрещены
  const allowed = new Set(['notifications', 'clipboard-read', 'clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(isOwn(wc.getURL()) && allowed.has(permission)));

  // Скачивание (Excel, PDF): стандартное окно «Сохранить как», по умолчанию — папка «Загрузки»
  session.defaultSession.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
  });

  createWindow();
  startAutoUpdate();
});

// Фоновое обновление приложения: проверка при запуске и каждые 4 часа; новая версия скачивается тихо и
// устанавливается при закрытии приложения (следующий запуск — уже новая). Ошибки сети не мешают работе.
function startAutoUpdate() {
  if (!autoUpdater || !app.isPackaged || process.env.PF_NO_UPDATE) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', () => {});
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 15_000);
  setInterval(check, 4 * 60 * 60 * 1000);
}

app.on('window-all-closed', () => app.quit());

// Защита: никакие встроенные страницы не получают доступ к Node и не открывают чужие окна
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (ev) => ev.preventDefault());
});
