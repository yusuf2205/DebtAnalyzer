import { NextResponse } from 'next/server';

/** Версия сборки сайта на сервере: открытые страницы сравнивают её со своей и незаметно переходят на новую (lib/app-update.tsx). */
export const dynamic = 'force-dynamic';
export function GET() {
  return NextResponse.json({ id: process.env.NEXT_PUBLIC_BUILD_ID ?? 'dev' }, { headers: { 'Cache-Control': 'no-store, max-age=0' } });
}
