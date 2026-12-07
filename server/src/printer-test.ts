/**
 * Uji printer sungguhan tanpa alur kiosk/pembayaran, lewat driver yang sama dengan produksi.
 *   npm run printer:test -w server -- [jumlah halaman] [nama printer]
 * Tanpa nama printer → printer default sistem. Memakai PRINTER_MODE dari server/.env (cups / windows).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { config } from './config.js';
import { PrinterError, sendToPrinter } from './services/printer.js';
import { psStderr, winError } from './services/winprint.js';
import type { DocumentRow, KioskRow } from './types.js';

assert.equal(winError('Normal', ''), null);
assert.equal(winError('Normal', 'Error, Printing'), 'Printer error');
assert.equal(winError('Offline', 'Error'), 'Printer offline (cek kabel USB / daya printer)');
assert.equal(psStderr('Printer X tidak ditemukan\r\n'), 'Printer X tidak ditemukan');
assert.equal(
  psStderr('#< CLIXML\r\n<Objs Version="1.1.0.1"><Obj S="progress"><AV>Preparing modules for first use.</AV></Obj><S S="Error">Akses &quot;USB002&quot; ditolak_x000D__x000A_</S></Objs>'),
  'Akses "USB002" ditolak',
);

const pages = Math.max(1, Number(process.argv[2] ?? 1));
const printer = process.argv[3];
if (config.printerMode === 'mock') {
  console.error('PRINTER_MODE=mock tidak mencetak apa pun. Set PRINTER_MODE=windows (atau cups) di server/.env');
  process.exit(1);
}

const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
for (let i = 1; i <= pages; i++) {
  const p = pdf.addPage([595.28, 841.89]);
  p.drawText('Cetakin - halaman uji printer', { x: 60, y: 760, size: 24, font });
  p.drawText(`Halaman ${i} dari ${pages} · ${new Date().toLocaleString('id-ID')}`, { x: 60, y: 725, size: 14, font });
}
const file = path.join(config.uploadDir, `printer-test-${Date.now()}.pdf`);
await fs.writeFile(file, await pdf.save());

const doc = { id: 'test', original_name: 'uji.pdf', kind: 'pdf', mime: 'application/pdf', preview_path: file, pages } as DocumentRow;
const started = Date.now();
console.log(`Mode ${config.printerMode} · printer: ${printer ?? '(default sistem)'} · ${pages} halaman`);
try {
  await sendToPrinter({
    jobId: `TEST-${Date.now().toString(36).toUpperCase()}`,
    kiosk: { location: printer ? `printer:${printer}` : '' } as KioskRow,
    pages: Array.from({ length: pages }, (_, i) => ({ doc, page: i + 1, mode: 'bw' as const })),
    onPage: async (p) => console.log(`  progres ${p.page}/${pages} (${((Date.now() - started) / 1000).toFixed(1)} dtk)`),
  });
  console.log('✔ Selesai');
} catch (e) {
  console.error(`✖ ${e instanceof PrinterError ? e.message : e}`);
  process.exitCode = 1;
} finally {
  await fs.unlink(file).catch(() => {});
}
