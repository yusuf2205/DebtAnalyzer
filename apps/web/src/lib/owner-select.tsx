'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

export interface Owner { id: string; name: string; role: string }
const ROLE: Record<string, string> = { SUPER_ADMIN: 'суперадмин', ADMIN: 'админ', FINANCE: 'финансы', MANAGER: 'менеджер', VIEWER: 'наблюдатель' };
export const roleLabel = (r: string) => ROLE[r] ?? r;

/** Сотрудники, которым можно назначить договор (список берётся один раз). */
export function useOwners(enabled: boolean) {
  const [owners, setOwners] = useState<Owner[]>([]);
  useEffect(() => { if (enabled) api<Owner[]>('GET', '/contracts/owners').then(setOwners).catch(() => {}); }, [enabled]);
  return owners;
}

/** Выбор сотрудника: «— не назначен —» снимает назначение (договор увидят только те, кто видит все договоры). */
export function OwnerSelect({ owners, value, onChange, label, disabled }: { owners: Owner[]; value: string; onChange: (v: string) => void; label: string; disabled?: boolean }) {
  return (
    <select className="input" style={{ padding: '4px 10px' }} aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">— не назначен (импорт) —</option>
      {owners.map((o) => <option key={o.id} value={o.id}>{o.name} · {roleLabel(o.role)}</option>)}
    </select>
  );
}
