import { headers } from 'next/headers';
import type { Metadata } from 'next';
import { TgApp } from './tg-app';

export const metadata: Metadata = { title: 'Procurement Finance — Telegram' };

/** Мини-приложение Telegram. Скрипт Telegram (telegram-web-app.js) — с nonce: CSP пропускает только скрипты с ним. */
export default async function TgPage() {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <>
      <script nonce={nonce} src="https://telegram.org/js/telegram-web-app.js" async />
      <TgApp />
    </>
  );
}
