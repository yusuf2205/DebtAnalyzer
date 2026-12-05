import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { checkPasswordPolicy } from '../src/auth/auth.service';

describe('политика паролей', () => {
  it('от 8 символов; отклоняет короткие, одинаковые символы, последовательности, распространённые и с почтой', () => {
    expect(() => checkPasswordPolicy('abcd123')).toThrow(/не менее 8/);
    expect(() => checkPasswordPolicy('')).toThrow();
    for (const bad of ['12345678', '87654321', 'abcdefgh', 'aaaaaaaa', 'abababab', '11112222', 'Password', 'QWERTY123', 'qwertyuiop', '1q2w3e4r', 'пароль123', 'abcabcabc'])
      expect(() => checkPasswordPolicy(bad), bad).toThrow();
    expect(() => checkPasswordPolicy('ivanov-2026!', 'ivanov@toppro.uz')).toThrow(/почты/);
    for (const ok of ['синий кот 7', 'Tashkent#2026', 'mango-river-41', 'Zx8!pq2Lm']) expect(() => checkPasswordPolicy(ok, 'ivanov@toppro.uz'), ok).not.toThrow();
  });
});

describe('конфигурация окружения', () => {
  // Docker Compose передаёт незаданные переменные пустыми строками (GOOGLE_REDIRECT_URI: ${GOOGLE_REDIRECT_URI:-})
  it('пустые значения необязательных переменных означают «не задано», а не ошибку', () => {
    const c = loadConfig({
      DATABASE_URL: 'postgresql://u:p@h:5432/d',
      GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GOOGLE_REDIRECT_URI: '', TOKEN_ENCRYPTION_KEY: '',
      INITIAL_ADMIN_EMAIL: '', INITIAL_ADMIN_PASSWORD: '',
    } as NodeJS.ProcessEnv);
    expect(c.google.oauthConfigured).toBe(false);
  });

  it('заданный, но некорректный URL по-прежнему отклоняется', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgresql://u:p@h:5432/d', GOOGLE_REDIRECT_URI: 'не-url' } as NodeJS.ProcessEnv)).toThrow(/GOOGLE_REDIRECT_URI/);
  });
});
