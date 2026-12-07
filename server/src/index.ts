import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { config } from './config.js';
import { all, pool, run } from './db.js';
import { requireCsrfHeader } from './lib/security.js';
import { HttpError } from './lib/util.js';
import { requireAuth, requirePasswordChanged, requireSuperAdmin } from './middleware/auth.js';
import { migrate } from './migrate.js';
import { initRealtime } from './realtime.js';
import { auditRouter } from './routes/admin/audit.js';
import { authRouter } from './routes/admin/auth.js';
import { customersRouter } from './routes/admin/customers.js';
import { dashboardRouter } from './routes/admin/dashboard.js';
import { kiosksRouter } from './routes/admin/kiosks.js';
import { tariffRouter } from './routes/admin/tariff.js';
import { transactionsRouter } from './routes/admin/transactions.js';
import { usersRouter } from './routes/admin/users.js';
import { kioskRouter } from './routes/kiosk.js';
import { mobileRouter } from './routes/mobile.js';
import { paymentRouter } from './routes/payment.js';
import { enqueuePrint, pollPendingPayments, sweep } from './services/orders.js';
import { setPrintAgentUrl } from './services/printer.js';
import { sameSecret } from './services/winprint.js';

await migrate(() => {});
if (!(await all('SELECT id FROM admin_users LIMIT 1')).length) {
  console.warn('⚠ Belum ada user admin. Jalankan: npm run db:seed');
}

// Order yang terputus saat server mati: lanjutkan cetak
await run("UPDATE orders SET status = 'print_paused', failure_reason = 'Server dimulai ulang saat mencetak' WHERE status = 'printing'");
for (const o of await all<{ id: string }>("SELECT id FROM orders WHERE status IN ('paid','print_paused')")) enqueuePrint(o.id);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);

// ---------------------------------------------------------------- Header keamanan
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        'font-src': ["'self'", 'https://fonts.gstatic.com'],
        'img-src': ["'self'", 'data:', 'blob:'],
        'connect-src': ["'self'", ...config.corsOrigins.map((o) => o.replace(/^http/, 'ws')), ...config.corsOrigins],
        'worker-src': ["'self'", 'blob:'],
        'object-src': ["'none'"],
        'frame-ancestors': ["'none'"],
        'form-action': ["'self'"],
        'base-uri': ["'self'"],
        'upgrade-insecure-requests': config.isProd ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: config.isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
    referrerPolicy: { policy: 'no-referrer' },
  }),
);
app.use((_req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  next();
});

app.use(
  cors({
    origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin)),
    credentials: true,
    allowedHeaders: ['Content-Type', 'X-Requested-With', 'X-Kiosk-Key', 'X-Session-Token', 'X-Session-Id'],
  }),
);
app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: false, limit: '50kb' }));
app.use(cookieParser());

// ---------------------------------------------------------------- Rate limit
const limiter = (windowMs: number, limit: number, message = 'Terlalu banyak permintaan. Coba lagi sebentar.') =>
  rateLimit({ windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: message } });
app.use('/api', limiter(60_000, 300));
app.use('/api/upload', limiter(10 * 60_000, 60, 'Terlalu banyak upload. Coba lagi beberapa menit lagi.'));
app.use('/api/pay', limiter(60_000, 30));
app.use('/api/kiosks/:code/sessions', limiter(60_000, 20));

// API tidak boleh di-cache (data pribadi)
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

app.get('/api/health', async (_req, res) => {
  const ok = await pool.query('SELECT 1').then(() => true).catch(() => false);
  res.status(ok ? 200 : 503).json({ ok });
});

// Print agent di PC kiosk melaporkan alamat Cloudflare Tunnel-nya tiap menit (PRINTER_MODE=remote)
app.post('/api/print-agent', (req, res) => {
  if (config.printerMode !== 'remote' || !sameSecret(req.headers.authorization ?? '', `Bearer ${config.printAgentSecret}`))
    return res.status(401).json({ error: 'Rahasia print agent salah' });
  const url = String(req.body?.url ?? '');
  if (!/^https:\/\/[\w.-]+(:\d+)?\/?$/.test(url)) return res.status(400).json({ error: 'url harus https://host' });
  setPrintAgentUrl(url);
  res.json({ ok: true });
});

app.use('/api', kioskRouter);
app.use('/api', mobileRouter);
app.use('/api', paymentRouter);

const admin = express.Router();
admin.use(requireCsrfHeader);
admin.use('/auth', authRouter);
admin.use(requireAuth, requirePasswordChanged);
admin.use('/dashboard', dashboardRouter);
admin.use('/transactions', transactionsRouter);
admin.use('/customers', customersRouter);
admin.use('/kiosks', kiosksRouter);
admin.use('/tariff', tariffRouter);
admin.use('/users', requireSuperAdmin, usersRouter);
admin.use('/audit', requireSuperAdmin, auditRouter);
app.use('/api/admin', admin);

app.use('/api', (_req, res) => res.status(404).json({ error: 'Endpoint tidak ditemukan' }));

// Produksi: sajikan hasil build frontend
const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist, { index: false, maxAge: '1h', setHeaders: (res, p) => p.includes('/assets/') && res.setHeader('Cache-Control', 'public, max-age=31536000, immutable') }));
  app.get('*', (_req, res) => res.sendFile(path.join(webDist, 'index.html')));
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err instanceof ZodError) return res.status(400).json({ error: err.issues[0]?.message ?? 'Data tidak valid' });
  if ((err as { type?: string })?.type === 'entity.too.large') return res.status(413).json({ error: 'Data terlalu besar' });
  if ((err as { type?: string })?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Format data tidak valid' });
  console.error(err);
  // Jangan bocorkan detail error/stack ke klien
  res.status(500).json({ error: 'Terjadi kesalahan pada server' });
});

const server = http.createServer(app);
server.headersTimeout = 30_000;
server.requestTimeout = 120_000;
initRealtime(server);

setInterval(() => void sweep().catch((e) => console.error('[sweep]', e.message)), 30_000);
void sweep().catch(() => {});
// Cek status QRIS tiap 5 detik (cadangan webhook Midtrans; tidak melakukan apa pun di mode mock)
setInterval(() => void pollPendingPayments().catch((e) => console.error('[midtrans]', e.message)), 5_000);

server.listen(config.port, () => {
  console.log(`✔ Cetakin API berjalan di http://localhost:${config.port} (${config.env})`);
  console.log(`  Printer: ${config.printerMode} · Pembayaran: ${config.paymentProvider} · WhatsApp: ${config.whatsappProvider}`);
  if (config.demoPayment) console.warn('⚠ ALLOW_MOCK_PAYMENT aktif: pembayaran SIMULASI di production. Matikan sebelum operasi nyata.');
});

const shutdown = () => {
  server.close();
  void pool.end().finally(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
