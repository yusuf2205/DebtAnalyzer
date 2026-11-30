'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { useLiveRefresh } from './live';
import { useSession } from './session';

export type DataQualityCounts = { blocked: number; blockedFixable: number; openIssues: number };

/** Сводка для Dashboard: сколько строк не загружено и сколько замечаний ждут проверки. */
export function useDataQualitySummary() {
  const { can } = useSession();
  const [c, setC] = useState<DataQualityCounts | null>(null);
  const load = useCallback(() => { if (can('import.view')) api<DataQualityCounts>('GET', '/data-quality/summary').then(setC).catch(() => {}); }, [can]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(load);
  return c;
}
