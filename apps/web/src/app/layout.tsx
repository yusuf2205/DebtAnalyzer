import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { RegisterSW } from '@/lib/register-sw';
import { AppUpdate } from '@/lib/app-update';
import { SPLASH_BOOT_SCRIPT, Splash } from '@/lib/splash';
import { SessionProvider } from '@/lib/session';
import { DialogHost } from '@/lib/dialogs';
import './globals.css';

export const metadata: Metadata = {
  title: 'Procurement Finance', description: 'Контроль договоров, оплат и задолженности перед поставщиками',
  icons: { icon: '/icons/icon.svg', apple: '/icons/apple-touch-icon.png' },
  appleWebApp: { capable: true, title: 'Procurement', statusBarStyle: 'default' },
};
export const viewport: Viewport = { themeColor: '#4f7a55', viewportFit: 'cover' }; // cover — чтобы учитывать вырезы экрана (safe-area)

/** Динамический рендеринг: Next подставляет CSP-nonce в свои скрипты только для динамических страниц (приложение закрыто входом, статика не нужна). */
export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <html lang="ru" suppressHydrationWarning>
      {/* Манифест запрашивается с cookie (crossOrigin=use-credentials): домен закрыт Cloudflare Access */}
      <head>
        <link rel="manifest" href="/manifest.webmanifest" crossOrigin="use-credentials" />
        {/* До первой отрисовки: тема и решение о заставке (см. lib/splash.tsx) */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: SPLASH_BOOT_SCRIPT }} />
      </head>
      <body><Splash /><SessionProvider>{children}</SessionProvider><DialogHost /><RegisterSW /><AppUpdate /></body>
    </html>
  );
}
