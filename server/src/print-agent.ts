/**
 * Print agent untuk PC kiosk Windows saat backend berjalan di cloud (Render, PRINTER_MODE=remote).
 * Menerima PDF dari backend lewat Cloudflare Tunnel lalu mencetak lewat spooler Windows.
 * Tidak butuh database / rahasia server: hanya .env.kiosk (BACKEND_URL, PRINT_AGENT_SECRET, PRINT_AGENT_PUBLIC_URL).
 *   node --env-file=.env.kiosk server/dist/print-agent.js          jalankan agen
 *   node --env-file=.env.kiosk server/dist/print-agent.js --test   cetak 1 halaman uji lalu keluar
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { sameSecret, windowsSpooler } from './services/winprint.js';

const secret = process.env.PRINT_AGENT_SECRET ?? '';
const port = Number(process.env.PRINT_AGENT_PORT || 4100);
const backend = (process.env.BACKEND_URL ?? '').replace(/\/$/, '');
const publicUrl = process.env.PRINT_AGENT_PUBLIC_URL ?? '';
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

if (process.argv.includes('--test')) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([595.28, 841.89]).drawText(`Cetakin - halaman uji print agent - ${new Date().toLocaleString('id-ID')}`, { x: 50, y: 760, size: 14, font });
  const file = path.join(os.tmpdir(), `cetakin-test-${Date.now()}.pdf`);
  await fs.writeFile(file, await pdf.save());
  try {
    await windowsSpooler(null).submit(file, false, `TEST-${Date.now()}`);
    console.log('Halaman uji terkirim ke printer default.');
  } catch (e) {
    console.error(`Gagal: ${errMsg(e)}`);
    process.exitCode = 1;
  } finally {
    await fs.unlink(file).catch(() => {});
  }
} else {
  if (secret.length < 32) {
    console.error('PRINT_AGENT_SECRET di .env.kiosk wajib diisi (minimal 32 karakter, sama dengan di Render).');
    process.exit(1);
  }

  /** Job berjalan di latar: Cloudflare memutus request > 100 detik, jadi backend memantau lewat GET /jobs/:title */
  const jobs = new Map<string, { done: boolean; error?: string; printer: string | null }>();
  const app = express();
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.use((req, res, next) => (sameSecret(req.headers.authorization ?? '', `Bearer ${secret}`) ? next() : res.status(401).json({ error: 'unauthorized' })));

  app.post('/jobs/:title', express.raw({ type: 'application/pdf', limit: '200mb' }), async (req, res) => {
    const title = req.params.title;
    if (!/^[\w-]{1,64}$/.test(title) || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Job tidak valid' });
    if (jobs.has(title)) return res.status(202).json({ ok: true }); // kiriman ulang dari backend: jangan cetak dobel
    const printer = String(req.headers['x-printer'] ?? '') || null;
    const job = { done: false, error: undefined as string | undefined, printer };
    jobs.set(title, job);
    setTimeout(() => jobs.delete(title), 3600_000).unref();
    const file = path.join(os.tmpdir(), `cetakin-${title}.pdf`);
    try {
      await fs.writeFile(file, req.body);
    } catch (e) {
      job.error = `Gagal menyimpan file: ${errMsg(e)}`;
      return res.status(500).json({ error: job.error });
    }
    console.log(`[job] ${title} diterima (${(req.body.length / 1024).toFixed(0)} KB)`);
    windowsSpooler(printer)
      .submit(file, req.headers['x-color'] === '1', title)
      .then(() => (job.done = true))
      .catch((e: unknown) => {
        job.error = errMsg(e);
        console.error(`[job] ${title} gagal: ${job.error}`);
      })
      .finally(() => fs.unlink(file).catch(() => {}));
    res.status(202).json({ ok: true });
  });

  app.get('/jobs/:title', async (req, res) => {
    const job = jobs.get(req.params.title);
    if (!job) return res.status(404).json({ error: 'Job tidak dikenal (print agent dimulai ulang?)' });
    if (job.error) return res.status(409).json({ error: job.error });
    try {
      const s = await windowsSpooler(job.printer).poll(req.params.title);
      // Selama skrip cetak masih jalan, job bisa belum masuk antrean Windows: tetap dianggap berjalan
      res.json({ pending: !job.done || s.pending, printed: s.printed });
    } catch (e) {
      res.status(409).json({ error: errMsg(e) });
    }
  });

  app.listen(port, '127.0.0.1', () => console.log(`✔ Print agent berjalan di http://127.0.0.1:${port}`));

  // Lapor alamat tunnel ke backend tiap menit (alamat quick tunnel berganti; backend di Render bisa restart)
  let registered = false;
  const register = () =>
    fetch(`${backend}/api/print-agent`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'x-requested-with': 'cetakin' },
      body: JSON.stringify({ url: publicUrl }),
      signal: AbortSignal.timeout(90_000), // Render paket gratis bisa butuh ~1 menit untuk bangun
    })
      .then(async (r) => {
        if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
        if (!registered) console.log(`✔ Terdaftar di backend ${backend} sebagai ${publicUrl}`);
        registered = true;
      })
      .catch((e: unknown) => {
        registered = false;
        console.warn(`⚠ Gagal lapor ke backend (${backend}): ${errMsg(e)}`);
      });
  if (!backend || !publicUrl) console.warn('⚠ BACKEND_URL / PRINT_AGENT_PUBLIC_URL kosong: backend tidak tahu alamat agen ini.');
  else {
    void register();
    setInterval(register, 60_000);
  }
}
