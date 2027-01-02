/** Выход: сохранённые для просмотра без интернета страницы и данные удаляются с устройства. */
export async function clearOfflineData() {
  try {
    if (typeof caches !== 'undefined') await Promise.all([caches.delete('pf-data'), caches.delete('pf-pages')]);
    navigator.serviceWorker?.controller?.postMessage({ type: 'pf-logout' });
  } catch { /* нет хранилища */ }
}
