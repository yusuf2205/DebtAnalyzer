'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { qs } from '@/lib/ui';
import { ToPhone } from '@/lib/devices';

function fmt(v: any, type: string): string {
  if (v === null || v === undefined || v === '') return '';
  if (type === 'text') return String(v);
  if (type === 'date') { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v)); return m ? `${m[3]}.${m[2]}.${m[1]}` : String(v); }
  const n = Number(v); if (!Number.isFinite(n)) return String(v);
  if (type === 'int') return n.toLocaleString('ru-RU');
  if (type === 'rate') return n.toLocaleString('ru-RU', { maximumFractionDigits: 6 });
  return n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Акт сверки с контрагентом: смотреть и скачивать (Excel, PDF) может каждый, кто видит контрагента. */
export default function SupplierStatementPage() {
  const { id } = useParams<{ id: string }>();
  const [name, setName] = useState('');
  const [f, setF] = useState({ status: 'ACTIVE', asOf: '' });
  const [r, setR] = useState<any>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => { api<any>('GET', `/suppliers/${id}`).then((s) => setName(s.name)).catch(() => {}); }, [id]);
  useEffect(() => {
    setLoading(true);
    api('GET', `/reports/statement/${id}?${qs(f)}`).then((x) => { setR(x); setError(''); }).catch((e) => { setError(e.message); setR(null); }).finally(() => setLoading(false));
  }, [id, f]);
  const href = (format: string) => `/api/reports/statement/${id}/export?${qs({ ...f, format })}`;

  return (
    <div className="space-y-4 max-w-7xl">
      <div>
        <Link href={`/suppliers/${id}`} className="muted text-sm">← {name || 'Контрагент'}</Link>
        <h1 className="text-xl font-semibold">Акт сверки{name ? ` — ${name}` : ''}</h1>
        <p className="muted">Все договоры с контрагентом: сумма, оплачено, остаток долга. Скачайте в Excel или PDF и отправьте контрагенту на подпись.</p>
      </div>
      {error && <p role="alert" className="b-err">{error}</p>}
      <div className="flex gap-2 flex-wrap items-center justify-between">
        <div className="flex gap-2 flex-wrap items-center">
          <select className="input" aria-label="Договоры" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}><option value="ACTIVE">Активные договоры</option><option value="ARCHIVED">Архивные</option><option value="ALL">Все</option></select>
          <label className="flex items-center gap-1 muted text-xs" title="Курсы валют берутся на эту дату">на дату<input className="input" type="date" value={f.asOf} onChange={(e) => setF({ ...f, asOf: e.target.value })} /></label>
        </div>
        {r && <div className="flex gap-2"><a className="btn btn-primary" href={href('xlsx')} download>Скачать Excel</a><a className="btn" href={href('pdf')} download>Скачать PDF</a><ToPhone href={href('pdf')} name="Акт сверки.pdf" className="btn" label="📲 PDF на телефон" /></div>}
      </div>
      {!r && !error && <p className="muted">{loading ? 'Формируем акт…' : ''}</p>}
      {r && (<>
        {r.warnings.map((w: string, i: number) => <p key={i} className="text-sm b-warn">⚠ {w}</p>)}
        <div className="panel overflow-auto" style={{ opacity: loading ? 0.6 : 1 }}>
          <table className="tbl"><thead><tr>{r.columns.map((c: any) => <th key={c.key} className={c.type === 'text' ? '' : 'num'}>{c.header}</th>)}</tr></thead>
            <tbody>{r.rows.map((row: any, i: number) => <tr key={i}>{r.columns.map((c: any) => <td key={c.key} className={c.type === 'text' ? '' : 'num'}>{fmt(row[c.key], c.type)}</td>)}</tr>)}
              {r.rows.length === 0 && <tr><td colSpan={r.columns.length} className="muted">Договоров с контрагентом нет</td></tr>}
              {r.totals.map((row: any, i: number) => <tr key={`t${i}`} style={{ fontWeight: 600, background: 'var(--bg)' }}>{r.columns.map((c: any) => <td key={c.key} className={c.type === 'text' ? '' : 'num'}>{fmt(row[c.key], c.type)}</td>)}</tr>)}</tbody></table>
        </div>
      </>)}
    </div>
  );
}
