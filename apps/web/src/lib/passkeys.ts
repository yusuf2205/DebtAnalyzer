'use client';
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { api } from './api';

/** Есть ли на устройстве вход по отпечатку / Face ID / Windows Hello (WebAuthn) — и безопасное ли соединение. */
export const passkeysSupported = () => typeof window !== 'undefined' && window.isSecureContext && browserSupportsWebAuthn();

/** Понятный текст вместо технической ошибки браузера. */
function nice(e: unknown): Error {
  const name = (e as { name?: string }).name;
  if (name === 'NotAllowedError' || name === 'AbortError') return new Error('Отменено или время вышло — попробуйте ещё раз.');
  if (name === 'InvalidStateError') return new Error('На этом устройстве вход по отпечатку уже включён.');
  if (name === 'SecurityError') return new Error('Вход по отпечатку работает только на сайте finance.toppro.uz (по https).');
  return e instanceof Error ? e : new Error(String(e));
}

/** Вход: телефон или компьютер спрашивает отпечаток / лицо / PIN и подписывает вызов ключом устройства. */
export async function loginWithPasskey<T>(): Promise<T> {
  const { challengeId, options } = await api<{ challengeId: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }>('POST', '/passkeys/login/options');
  let response;
  try { response = await startAuthentication({ optionsJSON: options }); } catch (e) { throw nice(e); }
  return (await api<{ user: T }>('POST', '/passkeys/login', { challengeId, response })).user;
}

/** Включить вход по отпечатку на этом устройстве (после обычного входа). */
export async function addPasskey(): Promise<{ id: string; name: string }> {
  const { challengeId, options } = await api<{ challengeId: string; options: Parameters<typeof startRegistration>[0]['optionsJSON'] }>('POST', '/passkeys/register/options');
  let response;
  try { response = await startRegistration({ optionsJSON: options }); } catch (e) { throw nice(e); }
  return api('POST', '/passkeys/register', { challengeId, response });
}
