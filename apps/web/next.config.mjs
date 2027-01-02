import path from 'node:path';
import { fileURLToPath } from 'node:url';
// ВАЖНО: адрес API для rewrites вычисляется при `next build` и сохраняется в сборке (во время запуска не читается).
// В Docker он задаётся аргументом сборки (deploy/Dockerfile.web, по умолчанию http://api:4000 — сервис Compose).
const API = process.env.API_INTERNAL_URL ?? 'http://localhost:4000';
// Версия сборки: открытые страницы сравнивают её с версией на сервере и сами переходят на новую (lib/app-update.tsx).
// Запоминается в окружении при первом чтении настроек: `next build` читает их в нескольких процессах (страницы, сервер),
// и у всех должна быть одна и та же версия — иначе сайт считал бы себя устаревшим сразу после сборки.
const BUILD_ID = (process.env.PF_BUILD_ID ||= `b${Date.now().toString(36)}`);

/** @type {import('next').NextConfig} */
export default {
  output: 'standalone',
  distDir: process.env.NEXT_DIST_DIR || '.next',
  outputFileTracingRoot: path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'),
  poweredByHeader: false,
  generateBuildId: async () => BUILD_ID,
  env: { NEXT_PUBLIC_BUILD_ID: BUILD_ID },
  // Браузер ходит только на свой origin; /api проксируется на backend — cookie same-site, CORS не нужен.
  async rewrites() { return [{ source: '/api/:path*', destination: `${API}/api/:path*` }]; },
  async headers() {
    // /tg — мини-приложение Telegram: в веб-версии Telegram открывается во фрейме (разрешено только telegram.org — см. middleware)
    return [{ source: '/((?!tg$|tg/).*)', headers: [{ key: 'X-Frame-Options', value: 'DENY' }] }, { source: '/(.*)', headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'same-origin' },
      { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=(), payment=()' },
      { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
      ...(process.env.NODE_ENV === 'production' ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }] : []),
    ] }];
  },
};
