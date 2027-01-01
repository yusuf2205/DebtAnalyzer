import { NextResponse, type NextRequest } from 'next/server';

/**
 * «Поделиться» → Procurement Finance (Android). Обычно файл перехватывает служебный скрипт (public/sw.js) и сохраняет его для
 * страницы «Загрузить договор». Если скрипт ещё не установлен (самый первый запуск) — просто открываем страницу загрузки.
 */
export function POST(req: NextRequest) {
  return NextResponse.redirect(new URL('/upload?shared=0', req.nextUrl.origin), 303);
}
