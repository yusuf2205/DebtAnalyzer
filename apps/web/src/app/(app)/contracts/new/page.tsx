'use client';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { ContractEditor } from '@/lib/contract-form';

export default function Page() { return <Suspense fallback={<p className="muted">Загрузка…</p>}><NewContract /></Suspense>; }

/** Новый договор — то же окно, что и на списке договоров (ссылка ?supplierId= подставляет контрагента). */
function NewContract() {
  const router = useRouter();
  const sp = useSearchParams();
  const sid = sp.get('supplierId');
  const [supplier, setSupplier] = useState<{ id: string; name: string } | null | undefined>(sid ? undefined : null);
  useEffect(() => { if (sid) api('GET', `/suppliers/${sid}`).then((s) => setSupplier({ id: s.id, name: s.name })).catch(() => setSupplier(null)); }, [sid]);
  if (supplier === undefined) return <p className="muted">Загрузка…</p>;
  return <ContractEditor preset={{ supplier }} onClose={() => router.push('/contracts')} onSaved={(id) => router.push(`/contracts/${id}`)} />;
}
