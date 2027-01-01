import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config';
import { docxText, pdfText } from '../memos/contract-extract';
import { itemKey, parseItems, type ItemRow } from '../memos/items-extract';
import { PrismaService } from '../prisma/prisma.service';

const BACKFILL_KEY = 'itemsBackfill';
const BACKFILL_VERSION = 'v1';

/** Товары договоров — основа истории цен. */
@Injectable()
export class PricesService implements OnApplicationBootstrap {
  private log = new Logger('Prices');
  constructor(private prisma: PrismaService) {}

  /** Товары из файла договора: только если у договора их ещё нет (повторная загрузка файла не дублирует строки). */
  async rememberItems(contractId: string, items: ItemRow[] | null | undefined, source: 'file' | 'ai' = 'file') {
    const rows = (items ?? []).filter((i) => i.name?.trim() && Number(i.price) > 0).slice(0, 200);
    if (!rows.length) return 0;
    if (await this.prisma.contractItem.count({ where: { contractId, source: { not: 'manual' } } })) return 0;
    const c = await this.prisma.contract.findUnique({ where: { id: contractId }, select: { currency: true } });
    if (!c) return 0;
    const base = await this.prisma.contractItem.count({ where: { contractId } });
    await this.prisma.contractItem.createMany({ data: rows.map((i, k) => ({
      contractId, position: base + k + 1, name: i.name.trim().slice(0, 300), nameKey: itemKey(i.name).slice(0, 300), unit: i.unit?.slice(0, 30) || null,
      qty: i.qty && Number(i.qty) > 0 ? i.qty : null, price: Number(i.price).toFixed(2), amount: i.amount && Number(i.amount) > 0 ? Number(i.amount).toFixed(2) : null, currency: c.currency, source,
    })) });
    return rows.length;
  }

  /** Один раз после обновления: товары из уже загруженных файлов договоров (по тексту, без ИИ). */
  onApplicationBootstrap() {
    if (loadConfig().NODE_ENV === 'test') return;
    setTimeout(() => { void this.backfill().catch((e) => this.log.warn(`Товары из файлов договоров: ${(e as Error).message}`)); }, 30_000).unref();
  }

  async backfill() {
    const done = await this.prisma.appSetting.findUnique({ where: { key: BACKFILL_KEY } });
    if ((done?.value as { version?: string } | null)?.version === BACKFILL_VERSION) return { contracts: 0, items: 0 };
    const docs = await this.prisma.contractDocument.findMany({
      where: { deletedAt: null, contract: { items: { none: {} } }, OR: [{ filename: { endsWith: '.pdf', mode: 'insensitive' } }, { filename: { endsWith: '.docx', mode: 'insensitive' } }] },
      select: { contractId: true, path: true, filename: true }, orderBy: { createdAt: 'asc' }, take: 5000,
    });
    let contracts = 0, items = 0;
    const seen = new Set<string>();
    for (const d of docs) {
      if (seen.has(d.contractId)) continue;
      try {
        const buf = await readFile(d.path);
        const text = d.filename.toLowerCase().endsWith('.pdf') ? await pdfText(buf) : await docxText(buf);
        const n = await this.rememberItems(d.contractId, parseItems(text));
        if (n) { contracts++; items += n; seen.add(d.contractId); }
      } catch { /* файл не читается — пропускаем */ }
    }
    await this.prisma.appSetting.upsert({ where: { key: BACKFILL_KEY }, create: { key: BACKFILL_KEY, value: { version: BACKFILL_VERSION, contracts, items, at: new Date().toISOString() } }, update: { value: { version: BACKFILL_VERSION, contracts, items, at: new Date().toISOString() } } });
    if (items) this.log.log(`Товары из файлов договоров: ${items} строк в ${contracts} договорах`);
    return { contracts, items };
  }
}
