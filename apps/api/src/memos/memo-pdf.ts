import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import type { MemoTemplate } from './memo-format';

const FONT = (f: string) => require.resolve(`dejavu-fonts-ttf/ttf/${f}`);

export interface MemoRow {
  contract: string;      // «ДОГ №1241Ш от 19.11.2026.»
  supplier: string;      // «ООО "FERRUM METALL GROUP"\nИНН/СТИР: 311692313»
  orderNo: string;       // № заказа/проект
  amount: string;        // «191 839 900»
  note: string;          // «76.98 % оплата (Финальная)»
}

export interface MemoPrint {
  number: string;
  date: string;          // ДД.ММ.ГГГГ
  /** Строки таблицы: один или несколько договоров */
  rows: MemoRow[];
  amountTitle: string;   // «Сумма оплаты в сумах»
  responsible: string;   // «Адилов Юсуф\n+998 90 123 45 67»
  /** «Итого» (по валютам) — когда строк больше одной */
  totals: string[];
  /** Сумма прописью (по валютам) */
  words: string[];
  cancelled?: boolean;
  /** Электронное согласование: по должности — «согласовано 31.12.2026 14:05» (печатается на линии подписи) */
  approvals?: { title: string; text: string; rejected?: boolean }[];
  /** Ссылка проверки для QR-кода на бланке: навести камеру телефона — записка на сайте, статус и подлинность */
  qr?: string | null;
}

const QR_SIZE = 44;   // pt ≈ 15 мм — уверенно читается камерой телефона с бумаги

/** QR-код векторными квадратами (резкий при любой печати). */
function drawQr(doc: PDFKit.PDFDocument, text: string, x: number, y: number, size: number) {
  const q = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = q.modules.size, m = size / n;
  doc.save().fillColor('#000');
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.modules.get(r, c)) doc.rect(x + c * m, y + r * m, m + 0.02, m + 0.02);
  doc.fill().restore();
}

const COLS = [
  { title: '№', w: 18, align: 'center' as const },
  { title: 'Договор/контракт', w: 84 },
  { title: 'Поставщик', w: 115 },
  { title: '№ Заказа/Проект', w: 60, align: 'center' as const },
  { title: 'Сумма оплаты', w: 78, align: 'center' as const, bold: true },
  { title: 'Примечание', w: 82, align: 'center' as const },
  { title: 'Ответственный', w: 98, align: 'center' as const },
];

/**
 * Печатная форма служебной записки: N одинаковых экземпляров на одном листе A4 (по умолчанию 3) с линией отреза.
 * Вёрстка повторяет бумажный образец: номер и дата слева курсивом с подчёркиванием, адресат справа жирным,
 * заголовок, просьба, таблица (по строке на договор), итог, сумма прописью и подписи.
 * Если записка с несколькими договорами не помещается в треть листа, экземпляров на листе становится меньше.
 */
export function renderMemoPdf(m: MemoPrint, t: MemoTemplate): Promise<Buffer> {
  return renderPdf(`Служебная записка ${m.number}`, (doc) => {
    const { copy, W, H } = layout(doc, m, t);
    // Сколько экземпляров помещается на лист: не больше, чем в бланке
    const need = copy(0, false);
    let copies: number = t.copiesPerPage;
    const topPad = (n: number) => (n === 3 ? 18 : 30);
    while (copies > 1 && need + topPad(copies) + 6 > H / copies) copies--;
    const slot = H / copies;
    // Строк в записке не больше 8 (MEMO_MAX_LINES) — один экземпляр всегда помещается на лист A4
    for (let k = 0; k < copies; k++) {
      const top = k * slot;
      copy(top + topPad(copies), true);
      if (m.cancelled) {
        doc.save().rotate(-18, { origin: [W / 2, top + slot / 2] }).font('B').fontSize(40).fillColor('#c00').opacity(0.25)
          .text('ОТМЕНЕНА', 0, top + slot / 2 - 20, { width: W, align: 'center', lineBreak: false }).restore();
        doc.opacity(1).fillColor('#000');
      }
      // Линия отреза между экземплярами
      if (k < copies - 1) doc.save().moveTo(12, top + slot).lineTo(W - 12, top + slot).dash(4, { space: 4 }).lineWidth(0.4).strokeColor('#888').stroke().undash().restore();
    }
  });
}

/**
 * Архив записок за период одним PDF: каждая записка — один экземпляр, записки идут подряд (сколько поместится на лист),
 * между ними линия; отменённые помечены «ОТМЕНЕНА».
 */
export function renderMemosArchivePdf(list: MemoPrint[], t: MemoTemplate, title: string): Promise<Buffer> {
  return renderPdf(title, (doc) => {
    const top = 24, gap = 12;
    let y = top;
    list.forEach((m, i) => {
      const { copy, W, H } = layout(doc, m, t);
      const need = copy(0, false);
      if (i > 0 && y + need > H - top) { doc.addPage(); y = top; }
      copy(y, true);
      if (m.cancelled) {
        doc.save().rotate(-12, { origin: [W / 2, y + need / 2] }).font('B').fontSize(30).fillColor('#c00').opacity(0.25)
          .text('ОТМЕНЕНА', 0, y + need / 2 - 15, { width: W, align: 'center', lineBreak: false }).restore();
        doc.opacity(1).fillColor('#000');
      }
      y += need + gap / 2;
      if (i < list.length - 1) doc.save().moveTo(12, y).lineTo(W - 12, y).dash(4, { space: 4 }).lineWidth(0.4).strokeColor('#888').stroke().undash().restore();
      y += gap / 2;
    });
  });
}

function renderPdf(title: string, draw: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 0, info: { Title: title, Author: 'Procurement Finance' } });
    doc.registerFont('R', FONT('DejaVuSerif.ttf'));
    doc.registerFont('B', FONT('DejaVuSerif-Bold.ttf'));
    doc.registerFont('I', FONT('DejaVuSerif-Italic.ttf'));
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try { draw(doc); } catch (e) { reject(e); return; }
    doc.end();
  });
}

/** Вёрстка одной записки: copy(top, draw) рисует экземпляр с верхней точки top (draw=false — только измеряет высоту). */
function layout(doc: PDFKit.PDFDocument, m: MemoPrint, t: MemoTemplate) {
    const W = doc.page.width, H = doc.page.height, X = 30, CW = W - 2 * X;
    const cols = COLS.map((c) => ({ ...c, title: c.title === 'Сумма оплаты' ? m.amountTitle : c.title }));
    const scale = CW / cols.reduce((a, c) => a + c.w, 0);
    const pad = 3;
    // Телефон не разрывается на две строки («+998 90 123 45 / 67»): пробелы в строке с телефоном — неразрывные
    const responsible = m.responsible.split('\n').map((l) => (/^\+?[\d\s()-]+$/.test(l) ? l.replace(/ /g, '\u00A0') : l)).join('\n');
    const nbInn = (t: string) => t.replace(/ИНН\/СТИР: (\d+)/, 'ИНН/СТИР:\u00A0$1');
    const rows = m.rows.map((r, i) => [String(i + 1), r.contract, nbInn(r.supplier), r.orderNo, r.amount, r.note, responsible]);
    const cellH = (c: (typeof cols)[number], text: string) => { doc.font(c.bold ? 'B' : 'R').fontSize(8.5); return doc.heightOfString(text, { width: c.w * scale - 2 * pad, align: c.align ?? 'left' }); };
    const hH = Math.max(...cols.map((c) => { doc.font('B').fontSize(8); return doc.heightOfString(c.title, { width: c.w * scale - 2 * pad, align: 'center' }); })) + 2 * pad;
    const rHs = rows.map((cells) => Math.max(...cols.map((c, i) => cellH(c, cells[i]!))) + 2 * pad);
    const footer = [...m.totals, ...m.words.map((w) => `Сумма прописью: ${w}`)];

    /** Рисует один экземпляр с верхней точки top (draw=false — только измеряет высоту). */
    const copy = (top: number, draw: boolean) => {
      let y = top;
      if (draw) doc.font('I').fontSize(9).fillColor('#000').text(`${m.number}  ${m.date}`, X, y, { underline: true, lineBreak: false });
      // QR-код проверки — под номером и датой, слева (место между номером и адресатом свободно)
      let qy = y;
      if (m.qr) {
        const top = y + 13;
        if (draw) {
          drawQr(doc, m.qr, X, top, QR_SIZE);
          doc.font('R').fontSize(6).fillColor('#555').text('Проверить записку:\nнаведите камеру\nтелефона на QR-код', X + QR_SIZE + 5, top + 8, { width: 80, lineGap: 0.5 });
          doc.fillColor('#000');
        }
        qy = top + QR_SIZE;
      }
      doc.font('B').fontSize(9);
      const ax = X + CW * 0.55, aw = CW * 0.45;
      let ay = y;
      for (const line of t.addressee) { const h = doc.heightOfString(line, { width: aw, align: 'right' }); if (draw) doc.text(line, ax, ay, { width: aw, align: 'right' }); ay += h; }
      y = Math.max(ay, y + 12, qy) + 6;
      doc.font('B').fontSize(11);
      if (draw) doc.text('СЛУЖЕБНАЯ ЗАПИСКА', X, y, { width: CW, align: 'center' });
      y += doc.heightOfString('СЛУЖЕБНАЯ ЗАПИСКА', { width: CW }) + 4;
      doc.font('R').fontSize(8.5);
      if (draw) doc.text(t.intro, X, y, { width: CW });
      y += doc.heightOfString(t.intro, { width: CW }) + 5;

      // Таблица: шапка и строки договоров
      if (draw) {
        let x = X;
        doc.lineWidth(0.6).strokeColor('#000');
        for (const c of cols) { const w = c.w * scale; doc.rect(x, y, w, hH).stroke(); doc.font('B').fontSize(8).text(c.title, x + pad, y + pad, { width: w - 2 * pad, align: 'center' }); x += w; }
      }
      y += hH;
      rows.forEach((cells, r) => {
        const rH = rHs[r]!;
        if (draw) {
          let x = X;
          for (const [i, c] of cols.entries()) {
            const w = c.w * scale;
            doc.rect(x, y, w, rH).stroke();
            const th = cellH(c, cells[i]!);
            doc.text(cells[i]!, x + pad, y + (rH - th) / 2, { width: w - 2 * pad, align: c.align ?? 'left' });
            x += w;
          }
        }
        y += rH;
      });
      y += 4;
      for (const f of footer) {
        doc.font(f.startsWith('Итого') ? 'B' : 'I').fontSize(8.5);
        if (draw) doc.text(f, X, y, { width: CW });
        y += doc.heightOfString(f, { width: CW }) + 1;
      }
      y += 8;

      // Подписи: должность слева, место для подписи, фамилия справа
      for (const s of t.signers) {
        if (draw) {
          doc.font('B').fontSize(8.5).text(s.title, X + 20, y, { width: CW * 0.45, lineBreak: false });
          doc.moveTo(X + CW * 0.52, y + 9).lineTo(X + CW * 0.72, y + 9).lineWidth(0.4).stroke();
          const a = m.approvals?.find((x) => x.title === s.title);
          if (a) {
            doc.save().fillColor(a.rejected ? '#b3261e' : '#1e6b2e').font('I').fontSize(6.5).text(a.text, X + CW * 0.52, y + 1, { width: CW * 0.2, align: 'center', lineBreak: false }).restore();
            doc.font('B').fontSize(8.5);
          }
          doc.font('B').text(s.name, X + CW * 0.75, y, { width: CW * 0.25 - 20, align: 'left', lineBreak: false });
        }
        y += 15;
      }
      return y - top;
    };

    return { copy, W, H };
}
