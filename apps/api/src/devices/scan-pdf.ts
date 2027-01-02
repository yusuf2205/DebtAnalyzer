import PDFDocument from 'pdfkit';

const A4 = { w: 595.28, h: 841.89 };

/**
 * Снимки страниц (JPEG/PNG, уже обрезанные и уменьшенные на телефоне) → один PDF: каждая страница — A4 в той же
 * ориентации, что снимок, изображение вписано целиком по центру.
 */
export async function imagesToPdf(pages: Buffer[], title: string): Promise<Buffer> {
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0, info: { Title: title, Creator: 'Procurement Finance' } });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((res, rej) => { doc.on('end', () => res(Buffer.concat(chunks))); doc.on('error', rej); });
  for (const buf of pages) {
    const img = (doc as unknown as { openImage(b: Buffer): { width: number; height: number } }).openImage(buf);
    const landscape = img.width > img.height;
    const w = landscape ? A4.h : A4.w, h = landscape ? A4.w : A4.h;
    doc.addPage({ size: 'A4', layout: landscape ? 'landscape' : 'portrait', margin: 0 });
    doc.image(img as never, 0, 0, { fit: [w, h], align: 'center', valign: 'center' });
  }
  doc.end();
  return done;
}
