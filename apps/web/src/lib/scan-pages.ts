'use client';

/** Одна снятая страница: готовый JPEG (обрезанный и уменьшенный) и его превью. */
export interface ScanPage { blob: Blob; url: string; cropped: boolean }

const MAX_SIDE = 2000;      // длинная сторона страницы в PDF, px — для чтения договора достаточно
const PROBE = 240;          // размер уменьшенной копии для поиска листа
const QUALITY = 0.85;

type Rect = { x: number; y: number; w: number; h: number };

/**
 * Где на снимке лист бумаги: светлая область на более тёмном фоне (стол). Порог яркости — по Оцу; лист — самая длинная
 * полоса строк и столбцов, где светлых точек больше половины. Не уверены (нет контраста, лист почти весь кадр или
 * слишком мал) — null, снимок остаётся как есть.
 */
export function findPaper(px: Uint8ClampedArray, w: number, h: number): Rect | null {
  const n = w * h, lum = new Uint8Array(n), hist = new Array<number>(256).fill(0);
  for (let i = 0; i < n; i++) { const v = (px[i * 4]! * 299 + px[i * 4 + 1]! * 587 + px[i * 4 + 2]! * 114) / 1000 | 0; lum[i] = v; hist[v]!++; }
  let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t]!;
  let sumB = 0, wB = 0, best = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]!; if (!wB) continue;
    const wF = n - wB; if (!wF) break;
    sumB += t * hist[t]!;
    const mB = sumB / wB, mF = (sum - sumB) / wF, between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; thr = t; }
  }
  let dark = 0, darkN = 0, light = 0, lightN = 0;
  for (let i = 0; i < n; i++) { if (lum[i]! > thr) { light += lum[i]!; lightN++; } else { dark += lum[i]!; darkN++; } }
  if (!lightN || !darkN || light / lightN - dark / darkN < 35) return null;
  const run = (ok: (i: number) => boolean, len: number): [number, number] | null => {
    let s = -1, b: [number, number] | null = null;
    for (let i = 0; i <= len; i++) {
      if (i < len && ok(i)) { if (s < 0) s = i; continue; }
      if (s >= 0 && (!b || i - 1 - s > b[1] - b[0])) b = [s, i - 1];
      s = -1;
    }
    return b;
  };
  const rowFrac = (y: number, x0 = 0, x1 = w - 1) => { let c = 0; for (let x = x0; x <= x1; x++) if (lum[y * w + x]! > thr) c++; return c / (x1 - x0 + 1); };
  const rows = run((y) => rowFrac(y) >= 0.45, h);
  if (!rows) return null;
  const colFrac = (x: number) => { let c = 0; for (let y = rows[0]; y <= rows[1]; y++) if (lum[y * w + x]! > thr) c++; return c / (rows[1] - rows[0] + 1); };
  const cols = run((x) => colFrac(x) >= 0.45, w);
  if (!cols) return null;
  const r = { x: cols[0], y: rows[0], w: cols[1] - cols[0] + 1, h: rows[1] - rows[0] + 1 };
  const area = (r.w * r.h) / n;
  if (area < 0.3 || area > 0.93) return null;
  return r;
}

async function decode(file: Blob): Promise<{ src: CanvasImageSource; w: number; h: number }> {
  try {
    const b = await createImageBitmap(file, { imageOrientation: 'from-image' });
    return { src: b, w: b.width, h: b.height };
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('Не удалось открыть снимок — сфотографируйте ещё раз')); img.src = url; });
      return { src: img, w: img.naturalWidth, h: img.naturalHeight };
    } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }
}

/** Снимок камеры → страница: автоматически обрезаны края (фон вокруг листа), уменьшено, JPEG. */
export async function preparePage(file: Blob): Promise<ScanPage> {
  const { src, w, h } = await decode(file);
  const k = Math.min(1, PROBE / Math.max(w, h));
  const pw = Math.max(1, Math.round(w * k)), ph = Math.max(1, Math.round(h * k));
  const probe = document.createElement('canvas'); probe.width = pw; probe.height = ph;
  const pc = probe.getContext('2d', { willReadFrequently: true })!;
  pc.drawImage(src, 0, 0, pw, ph);
  const found = findPaper(pc.getImageData(0, 0, pw, ph).data, pw, ph);
  let crop = { x: 0, y: 0, w, h };
  if (found) {
    const pad = 0.01;   // чуть внутрь, чтобы не осталось полоски фона
    const x = (found.x / pw + pad) * w, y = (found.y / ph + pad) * h;
    crop = { x, y, w: (found.w / pw - 2 * pad) * w, h: (found.h / ph - 2 * pad) * h };
  }
  const s = Math.min(1, MAX_SIDE / Math.max(crop.w, crop.h));
  const out = document.createElement('canvas'); out.width = Math.round(crop.w * s); out.height = Math.round(crop.h * s);
  const oc = out.getContext('2d')!;
  oc.fillStyle = '#fff'; oc.fillRect(0, 0, out.width, out.height);
  oc.drawImage(src, crop.x, crop.y, crop.w, crop.h, 0, 0, out.width, out.height);
  if ('close' in src && typeof (src as ImageBitmap).close === 'function') (src as ImageBitmap).close();
  const blob = await new Promise<Blob>((res, rej) => out.toBlob((b) => (b ? res(b) : rej(new Error('Не удалось подготовить снимок'))), 'image/jpeg', QUALITY));
  return { blob, url: URL.createObjectURL(blob), cropped: !!found };
}
