/**
 * Все файлы тестов идут в одном процессе (singleFork), поэтому process.env, изменённый одним файлом
 * (например, security.test.ts ставит LOGIN_RATE_LIMIT=4), иначе достался бы следующим и ломал им вход (429).
 * Перед каждым файлом окружение возвращается к исходному — тому, что было перед первым файлом.
 */
const store = process as unknown as { __pfEnvBaseline?: Record<string, string | undefined> };
store.__pfEnvBaseline ??= { ...process.env };
const base = store.__pfEnvBaseline;
for (const k of Object.keys(process.env)) if (!(k in base)) delete process.env[k];
for (const [k, v] of Object.entries(base)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
