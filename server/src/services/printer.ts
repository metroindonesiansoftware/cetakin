import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PDFDocument } from 'pdf-lib';
import { config } from '../config.js';
import { one, run, nowIso } from '../db.js';
import type { DocumentRow, KioskRow, PageSelection, PrintMode } from '../types.js';
import { PrinterError, type Spooler, windowsSpooler } from './winprint.js';

export { PrinterError };
const execFileAsync = promisify(execFile);

/** Masalah di file order (bukan di printer): order gagal, tapi kiosk tidak dikunci. */
export class DocumentError extends PrinterError {}

export interface PrintPage {
  doc: DocumentRow;
  page: number;
  mode: Exclude<PrintMode, 'skip'>;
}

export interface PrintJob {
  jobId: string;
  kiosk: KioskRow;
  pages: PrintPage[];
  /** dipanggil setiap satu halaman selesai dicetak */
  onPage: (page: PrintPage) => Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Mengurangi kertas & tinta di kiosk setelah satu halaman tercetak. */
export async function consumeSupplies(kioskId: number, mode: 'bw' | 'color') {
  await run(
    `UPDATE kiosks SET paper_sheets = GREATEST(paper_sheets - 1, 0),
       ink_black_pct = GREATEST(ink_black_pct - ?, 0),
       ink_color_pct = GREATEST(ink_color_pct - ?, 0),
       last_heartbeat = ?
     WHERE id = ?`,
    mode === 'bw' ? 0.04 : 0.02,
    mode === 'color' ? 0.12 : 0,
    nowIso(),
    kioskId,
  );
}

/** Pemeriksaan kesiapan printer sebelum mengirim job (flowchart: "Printer siap?"). */
export function checkReady(kiosk: KioskRow, pages: PrintPage[]): string | null {
  if (!kiosk.active) return 'Kiosk nonaktif';
  if (kiosk.printer_status === 'offline') return 'Printer offline';
  if (kiosk.printer_status === 'paused') return 'Printer dijeda oleh admin';
  if (kiosk.printer_status === 'error') return kiosk.printer_message ?? 'Printer bermasalah';
  if (kiosk.paper_sheets <= 0) return 'Kertas habis';
  if (pages.some((p) => p.mode === 'bw') && kiosk.ink_black_pct <= 0) return 'Tinta hitam habis';
  if (pages.some((p) => p.mode === 'color') && kiosk.ink_color_pct <= 0) return 'Tinta warna habis';
  return null;
}

/** Printer simulasi: mencetak halaman satu per satu dan gagal bila kertas/tinta habis di tengah jalan. */
async function mockPrint(job: PrintJob) {
  for (const p of job.pages) {
    await sleep(config.mockSecondsPerPage * 1000);
    const k = (await one<KioskRow>('SELECT * FROM kiosks WHERE id = ?', job.kiosk.id))!;
    if (k.printer_status !== 'online') throw new PrinterError(k.printer_message ?? 'Printer berhenti');
    if (k.paper_sheets <= 0) throw new PrinterError('Kertas habis (paper out)');
    if (p.mode === 'color' && k.ink_color_pct <= 0) throw new PrinterError('Tinta warna habis');
    if (k.ink_black_pct <= 0) throw new PrinterError('Tinta hitam habis');
    await job.onPage(p);
  }
}

/** Gabungkan halaman terpilih menjadi satu PDF untuk dikirim ke printer. */
async function buildPdf(pages: PrintPage[]): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  const cache = new Map<string, PDFDocument>();
  for (const p of pages) {
    const src = p.doc.preview_path;
    if (!src) throw new DocumentError(`Dokumen ${p.doc.original_name} belum bisa dirender (LibreOffice tidak tersedia)`);
    if (p.doc.kind === 'image') {
      const bytes = await fs.readFile(src);
      const img = p.doc.mime === 'image/png' ? await out.embedPng(bytes) : await out.embedJpg(bytes);
      const A4 = [595.28, 841.89] as const;
      const [w, h] = img.width > img.height ? [A4[1], A4[0]] : A4;
      const scale = Math.min((w - 36) / img.width, (h - 36) / img.height);
      out.addPage([w, h]).drawImage(img, {
        x: (w - img.width * scale) / 2,
        y: (h - img.height * scale) / 2,
        width: img.width * scale,
        height: img.height * scale,
      });
      continue;
    }
    let doc = cache.get(src);
    if (!doc) {
      doc = await PDFDocument.load(await fs.readFile(src));
      cache.set(src, doc);
    }
    const [copied] = await out.copyPages(doc, [p.page - 1]);
    out.addPage(copied);
  }
  return out.save();
}

/**
 * Nama printer dari kolom kiosk.location bila diawali "printer:" atau "cups:"
 * (mis. "printer:EPSON L120 Series"). Kosong → printer default sistem.
 */
function printerName(kiosk: KioskRow): string | null {
  const raw = kiosk.location.match(/^(?:printer|cups):(.+)$/)?.[1]?.trim();
  return raw && /^[\w .()-]{1,128}$/.test(raw) ? raw : null;
}

/**
 * Halaman dikelompokkan per mode (B/W / warna) berurutan, tiap kelompok satu job printer,
 * lalu antrean dipantau tiap detik untuk progres per halaman.
 */
async function spoolPrint(job: PrintJob, spooler: Spooler) {
  const groups: PrintPage[][] = [];
  for (const p of job.pages) {
    const last = groups[groups.length - 1];
    if (last && last[0].mode === p.mode) last.push(p);
    else groups.push([p]);
  }
  for (const [i, group] of groups.entries()) {
    const title = `${job.jobId}-${i}`;
    const file = path.join(config.uploadDir, `${title}.pdf`);
    await fs.writeFile(file, await buildPdf(group));
    try {
      const handle = await spooler.submit(file, group[0].mode === 'color', title);
      let done = 0;
      let fails = 0;
      for (let t = 0; t < 600; t++) {
        await sleep(1000);
        // Cek antrean sesekali gagal saat spooler sibuk mencetak: baru dianggap error bila 5x berturut-turut
        const s = await spooler.poll(handle).then(
          (r) => ((fails = 0), r),
          (e: unknown) => {
            if (++fails >= 5) throw e;
            return null;
          },
        );
        if (!s) continue;
        // shortcut: spooler tidak tahu kapan kertas benar-benar keluar; fallback estimasi ~3 detik/halaman
        const estimate = s.pending ? Math.min(group.length - 1, Math.max(s.printed ?? 0, Math.floor(t / 3))) : group.length;
        while (done < estimate) await job.onPage(group[done++]);
        if (!s.pending) break;
      }
      if (done < group.length) throw new PrinterError('Printer tidak merespons (timeout)');
    } finally {
      await fs.unlink(file).catch(() => {});
    }
  }
}

/** CUPS (mini-PC Linux): `lp` dengan argumen array, tanpa shell → aman dari command injection. */
function cupsSpooler(printer: string | null): Spooler {
  return {
    async submit(file, color, title) {
      const args = [...(printer ? ['-d', printer] : []), '-t', title, '-o', color ? 'ColorModel=RGB' : 'ColorModel=Gray', file];
      const { stdout } = await execFileAsync('lp', args).catch((e: Error) => {
        throw new PrinterError(`Gagal mengirim ke printer: ${e.message}`);
      });
      return stdout.match(/request id is (\S+)/)?.[1];
    },
    async poll(cupsJob) {
      const { stdout } = await execFileAsync('lpstat', ['-o']).catch(() => ({ stdout: '' }));
      return { pending: cupsJob ? stdout.includes(cupsJob) : false };
    },
  };
}

/**
 * Print agent di PC kiosk (backend di cloud): PDF dikirim lewat Cloudflare Tunnel.
 * Alamat tunnel dilaporkan agen tiap menit (POST /api/print-agent), karena quick tunnel berganti alamat tiap start.
 * shortcut: satu agen untuk semua kiosk, cukup untuk 1 kiosk; untuk banyak cabang simpan alamat per kiosk di database.
 */
let agentUrl = '';
export function setPrintAgentUrl(url: string) {
  agentUrl = url.replace(/\/$/, '');
}

function remoteSpooler(printer: string | null): Spooler {
  const call = async (p: string, init: { method?: string; body?: Blob; headers?: Record<string, string> } = {}) => {
    if (!agentUrl) throw new PrinterError('Agen printer belum tersambung. Jalankan start-kiosk.bat di PC kiosk.');
    const res = await fetch(agentUrl + p, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${config.printAgentSecret}` },
      signal: AbortSignal.timeout(60_000),
    }).catch(() => {
      throw new PrinterError('Agen printer tidak bisa dihubungi (cek PC kiosk & internet).');
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string; pending?: boolean; printed?: number };
    if (!res.ok) throw new PrinterError(body.error ?? `Agen printer error (HTTP ${res.status})`);
    return body;
  };
  return {
    async submit(file, color, title) {
      const headers = { 'content-type': 'application/pdf', 'x-color': color ? '1' : '0', 'x-printer': printer ?? '' };
      await call(`/jobs/${title}`, { method: 'POST', body: new Blob([await fs.readFile(file)]), headers });
      return title;
    },
    async poll(title) {
      const s = await call(`/jobs/${title}`);
      return { pending: !!s.pending, printed: s.printed };
    },
  };
}

export async function sendToPrinter(job: PrintJob) {
  if (config.printerMode === 'cups') return spoolPrint(job, cupsSpooler(printerName(job.kiosk)));
  if (config.printerMode === 'windows') return spoolPrint(job, windowsSpooler(printerName(job.kiosk)));
  if (config.printerMode === 'remote') return spoolPrint(job, remoteSpooler(printerName(job.kiosk)));
  return mockPrint(job);
}

export function expandSelection(selection: PageSelection[], docs: DocumentRow[]): PrintPage[] {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const pages: PrintPage[] = [];
  for (const s of selection) {
    const doc = byId.get(s.docId);
    if (!doc || s.mode === 'skip') continue;
    pages.push({ doc, page: s.page, mode: s.mode });
  }
  return pages;
}
