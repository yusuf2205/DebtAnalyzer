'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { OpsPanel } from '@/lib/ops';
import { confirmDialog } from '@/lib/dialogs';

const LEVEL: Record<string, [string, string]> = { ok: ['OK', 'b-ok'], warn: ['Внимание', 'b-warn'], error: ['Проблема', 'b-err'] };

export default function SystemPage() {
  const [s, setS] = useState<any>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api('GET', '/system/status').then((r) => { setS(r); setError(''); }).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t); }, [load]);

  const markPc = async () => { if (!await confirmDialog('Подтвердите: резервная копия восстановлена на другом компьютере, данные проверены.')) return; try { await api('POST', '/system/mark-restore-pc'); await load(); } catch (e) { setError((e as Error).message); } };
  const [requireDoc, setRequireDoc] = useState<boolean | null>(null);
  useEffect(() => { api<{ requireDocument: boolean }>('GET', '/system/policy').then((r) => setRequireDoc(r.requireDocument)).catch(() => {}); }, []);
  const toggleDoc = async (v: boolean) => { try { const r = await api<{ requireDocument: boolean }>('PUT', '/system/policy', { requireDocument: v }); setRequireDoc(r.requireDocument); } catch (e) { setError((e as Error).message); } };
  const [tour, setTour] = useState<boolean | null>(null);
  useEffect(() => { api<{ enabled: boolean }>('GET', '/auth/tour/settings').then((r) => setTour(r.enabled)).catch(() => {}); }, []);
  const toggleTour = async (v: boolean) => { try { const r = await api<{ enabled: boolean }>('PUT', '/auth/tour/settings', { enabled: v }); setTour(r.enabled); } catch (e) { setError((e as Error).message); } };
  const up = s ? `${Math.floor(s.uptimeSec / 3600)} ч ${Math.floor((s.uptimeSec % 3600) / 60)} мин` : '';
  return (
    <div className="space-y-4 max-w-4xl">
      <div><h1 className="text-xl font-semibold">Состояние системы</h1><p className="muted">Проверки, которые стоит просматривать после каждого обновления и раз в неделю. Страница обновляется сама.</p></div>
      {error && <p role="alert" className="b-err">{error}</p>}
      {s && (<>
        <div className="panel p-4 flex items-center gap-3 flex-wrap" style={{ borderColor: `var(--${s.status === 'ok' ? 'paid' : s.status === 'warn' ? 'pending' : 'debt'})` }}>
          <span className={`badge ${LEVEL[s.status][1]}`}>{LEVEL[s.status][0]}</span>
          <span>{s.status === 'ok' ? 'Все проверки пройдены' : s.status === 'warn' ? 'Есть предупреждения' : 'Есть проблемы, требующие внимания'}</span>
          <span className="muted text-xs ml-auto">работает {up} · Node {s.node} · {s.env}</span>
        </div>
        <div className="panel overflow-x-auto"><table className="tbl"><thead><tr><th>Проверка</th><th>Статус</th><th>Подробности</th></tr></thead>
          <tbody>{s.checks.map((c: any) => <tr key={c.id}><td className="whitespace-nowrap">{c.title}</td><td><span className={`badge ${LEVEL[c.status][1]}`}>{LEVEL[c.status][0]}</span></td><td className="text-sm">{c.detail}{c.id === 'restore-pc' && <> <button className="btn ml-2" onClick={markPc}>Отметить выполненным</button></>}</td></tr>)}</tbody></table></div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {[['Активных пользователей', s.counters.activeUsers], ['Активных сессий', s.counters.activeSessions], ['Открытых сверок', s.counters.openReconciliations], ['Платежей на подтверждении', s.counters.pendingPayments]].map(([l, v]) => (
            <div key={l as string} className="panel p-3"><div className="muted text-xs">{l}</div><div className="text-lg font-semibold">{v}</div></div>))}
        </div>
        {requireDoc !== null && (
          <section className="panel p-4 space-y-1">
            <h2 className="font-semibold">Правила платежей</h2>
            <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" style={{ accentColor: 'var(--accent)', width: 16, height: 16 }} checked={requireDoc} onChange={(e) => toggleDoc(e.target.checked)} />Для подтверждения платежа нужен приложенный документ (платёжное поручение или выписка)</label>
            <p className="muted text-xs">Если включено, «Подтвердить» вернёт ошибку, пока к платежу не приложен файл. Изменение записывается в журнал аудита.</p>
          </section>)}
        {tour !== null && (
          <section className="panel p-4 space-y-1">
            <h2 className="font-semibold">Подсказки для новых пользователей</h2>
            <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" style={{ accentColor: 'var(--accent)', width: 16, height: 16 }} checked={tour} onChange={(e) => toggleTour(e.target.checked)} />Показывать знакомство с сайтом при первом входе</label>
            <p className="muted text-xs">Каждый сотрудник видит подсказки один раз — только по своим разделам. Заново — кнопка «Подсказки» в меню (работает всегда).</p>
          </section>)}
        <OpsPanel />
        <details className="panel p-4">
          <summary className="font-semibold cursor-pointer">Вход без кода на почту (Cloudflare Access)</summary>
          <div className="text-sm space-y-2 mt-2">
            <p className="muted">Экран «Log in to finance» с кодом на почту — это Cloudflare Access, он настраивается в кабинете Cloudflare (one.dash.cloudflare.com → Zero Trust), не в приложении.</p>
            <p><b>1. Реже спрашивать.</b> Access → Applications → finance → Session Duration → <b>1 month</b> → Save. Код — раз в месяц на устройство.</p>
            <p><b>2. Одной кнопкой.</b> Settings → Authentication → Login methods → Add new → <b>Google</b> (Client ID и secret из Google Cloud Console, redirect — адрес, который покажет Cloudflare). Затем в приложении finance → Login methods: включить Google, выключить One-time PIN, включить Instant Auth.</p>
            <p><b>3. Сигнал из Google Sheets.</b> Add an application → Self-hosted: домен finance.toppro.uz, путь <code>api/sheet-sync/hook/*</code>, политика <b>Bypass</b> → Everyone. Без ключа адрес отвечает 404.</p>
            <p className="muted text-xs">Подробно: docs/CLOUDFLARE_ACCESS.md в репозитории.</p>
          </div>
        </details>
        <p className="muted text-xs">Мониторинг извне: направьте Uptime Kuma (или аналог) на <code>/api/health</code> — ответ 200 при исправной базе данных, 503 при её недоступности.</p>
      </>)}
    </div>
  );
}
