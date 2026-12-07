import path from 'node:path';
import { z } from 'zod';

/**
 * Semua konfigurasi & rahasia dibaca dari environment (server/.env, tidak pernah di-commit).
 * Server menolak start bila nilai wajib kosong / lemah, supaya tidak pernah jalan dengan default yang tidak aman.
 */
const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');
const int = (d: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? d : Number(v)))
    .pipe(z.number().finite());

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: int(4000),
    PUBLIC_URL: z.string().url().default('http://localhost:5173'),
    /** Origin tambahan yang boleh memanggil API (dipisah koma). PUBLIC_URL selalu diizinkan. */
    CORS_ORIGINS: z.string().default(''),
    /** Jumlah reverse proxy di depan server (Nginx/Cloudflare) agar IP rate-limit benar. */
    TRUST_PROXY: int(0),
    TIMEZONE: z.string().default('Asia/Jakarta'),

    DATABASE_URL: z.string().startsWith('postgres', 'DATABASE_URL harus URL Postgres (Supabase)'),
    DIRECT_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().startsWith('postgres').optional()),
    DATABASE_SSL: z
      .string()
      .optional()
      .transform((v) => v !== 'false'),
    DATABASE_POOL_MAX: int(10),

    JWT_SECRET: z.string().min(32, 'JWT_SECRET minimal 32 karakter acak (buat: openssl rand -hex 32)'),
    JWT_EXPIRES_IN: z.string().default('8h'),
    /** Rahasia untuk hash kunci perangkat kiosk */
    KIOSK_KEY_PEPPER: z.string().min(32, 'KIOSK_KEY_PEPPER minimal 32 karakter acak'),

    DATA_DIR: z.string().default('./data'),
    UPLOAD_SESSION_TTL: int(300),
    PAYMENT_TTL: int(300),
    RETENTION_MINUTES: int(0),
    MAX_FILE_MB: int(20),
    MAX_DOCS_PER_SESSION: int(10),
    MAX_PAGES_PER_SESSION: int(300),

    PAYMENT_PROVIDER: z.enum(['mock', 'midtrans']).default('mock'),
    MIDTRANS_SERVER_KEY: z.string().default(''),
    MIDTRANS_IS_PRODUCTION: bool,
    QRIS_NMID: z.string().default('ID1026xxxx'),

    WHATSAPP_PROVIDER: z.enum(['console', 'fonnte']).default('console'),
    FONNTE_TOKEN: z.string().default(''),

    PRINTER_MODE: z.enum(['mock', 'cups', 'windows', 'remote']).default('mock'),
    /** remote = backend di cloud, cetak lewat print agent di PC kiosk. Rahasia yang sama diisi di .env.kiosk */
    PRINT_AGENT_SECRET: z.string().default(''),
    MOCK_PRINT_SECONDS_PER_PAGE: int(1.2),

    COMPANY_NAME: z.string().default('PT Cetakin Gralana Prima'),

    /**
     * Izinkan pembayaran simulasi di production (untuk masa demo sebelum Midtrans aktif).
     * Siapa pun yang memindai QR bisa "membayar" tanpa uang sungguhan — matikan sebelum operasi nyata.
     */
    ALLOW_MOCK_PAYMENT: bool,

    /** Kode kiosk yang dibuka di halaman root (/) */
    KIOSK_CODE: z.string().default('CTK-A01'),
    /**
     * true = layar kiosk wajib kunci perangkat (untuk banyak kiosk/cabang).
     * false = 1 kiosk tanpa kunci; akses sesi & order tetap dibatasi dengan ID sesi acak.
     */
    KIOSK_REQUIRE_KEY: bool,

    SEED_ADMIN_NAME: z.string().default('Super Admin'),
    SEED_ADMIN_EMAIL: z.preprocess((v) => (v === '' ? undefined : v), z.string().email().optional()),
    SEED_ADMIN_PASSWORD: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  })
  .superRefine((e, ctx) => {
    if (e.NODE_ENV === 'production') {
      if (e.PAYMENT_PROVIDER === 'mock' && !e.ALLOW_MOCK_PAYMENT)
        ctx.addIssue({
          code: 'custom',
          path: ['PAYMENT_PROVIDER'],
          message: 'mode mock (pembayaran simulasi) dilarang di production. Pakai midtrans, atau set ALLOW_MOCK_PAYMENT=true khusus masa demo',
        });
      if (!e.PUBLIC_URL.startsWith('https://'))
        ctx.addIssue({ code: 'custom', path: ['PUBLIC_URL'], message: 'wajib https:// di production' });
    }
    if (e.PAYMENT_PROVIDER === 'midtrans') {
      const key = e.MIDTRANS_SERVER_KEY;
      if (!key) ctx.addIssue({ code: 'custom', path: ['MIDTRANS_SERVER_KEY'], message: 'wajib diisi (Midtrans Dashboard → Settings → Access Keys → Server Key)' });
      // Server key sandbox diawali "SB-Mid-server-", production "Mid-server-"
      else if (key.startsWith('SB-') === e.MIDTRANS_IS_PRODUCTION)
        ctx.addIssue({
          code: 'custom',
          path: ['MIDTRANS_SERVER_KEY'],
          message: e.MIDTRANS_IS_PRODUCTION ? 'ini server key SANDBOX (SB-...), tapi MIDTRANS_IS_PRODUCTION=true' : 'ini server key PRODUCTION, tapi MIDTRANS_IS_PRODUCTION=false. Pakai key sandbox (SB-Mid-server-...) untuk uji coba',
        });
    }
    if (e.PRINTER_MODE === 'remote' && e.PRINT_AGENT_SECRET.length < 32)
      ctx.addIssue({ code: 'custom', path: ['PRINT_AGENT_SECRET'], message: 'wajib minimal 32 karakter acak untuk PRINTER_MODE=remote' });
    if (e.DATABASE_URL.includes('[YOUR-PASSWORD]') || e.DIRECT_URL?.includes('[YOUR-PASSWORD]'))
      ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'ganti [YOUR-PASSWORD] dengan password database Supabase' });
    if (e.SEED_ADMIN_PASSWORD !== undefined && !(e.SEED_ADMIN_PASSWORD.length >= 12 && /[a-z]/.test(e.SEED_ADMIN_PASSWORD) && /[A-Z]/.test(e.SEED_ADMIN_PASSWORD) && /\d/.test(e.SEED_ADMIN_PASSWORD)))
      ctx.addIssue({ code: 'custom', path: ['SEED_ADMIN_PASSWORD'], message: 'minimal 12 karakter, ada huruf besar, huruf kecil, dan angka (atau kosongkan agar dibuat acak)' });
  });

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('\n✖ Konfigurasi server/.env tidak valid:');
  for (const i of parsed.error.issues) console.error(`  - ${i.path.join('.')}: ${i.message}`);
  console.error('  Lihat server/.env.example\n');
  process.exit(1);
}
const env = parsed.data;
const dataDir = path.resolve(env.DATA_DIR);

export const config = {
  env: env.NODE_ENV,
  isProd: env.NODE_ENV === 'production',
  port: env.PORT,
  publicUrl: env.PUBLIC_URL.replace(/\/$/, ''),
  corsOrigins: [env.PUBLIC_URL.replace(/\/$/, ''), ...env.CORS_ORIGINS.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)],
  trustProxy: env.TRUST_PROXY,
  timezone: env.TIMEZONE,
  databaseUrl: env.DATABASE_URL,
  directUrl: env.DIRECT_URL ?? env.DATABASE_URL,
  databaseSsl: env.DATABASE_SSL,
  databasePoolMax: env.DATABASE_POOL_MAX,
  jwtSecret: env.JWT_SECRET,
  jwtExpiresIn: env.JWT_EXPIRES_IN,
  kioskKeyPepper: env.KIOSK_KEY_PEPPER,
  dataDir,
  uploadDir: path.join(dataDir, 'uploads'),
  uploadSessionTtl: env.UPLOAD_SESSION_TTL,
  paymentTtl: env.PAYMENT_TTL,
  retentionMinutes: env.RETENTION_MINUTES,
  maxFileSize: env.MAX_FILE_MB * 1024 * 1024,
  maxDocsPerSession: env.MAX_DOCS_PER_SESSION,
  maxPagesPerSession: env.MAX_PAGES_PER_SESSION,
  paymentProvider: env.PAYMENT_PROVIDER,
  demoPayment: env.NODE_ENV === 'production' && env.PAYMENT_PROVIDER === 'mock',
  kioskCode: env.KIOSK_CODE,
  kioskRequireKey: env.KIOSK_REQUIRE_KEY,
  midtransServerKey: env.MIDTRANS_SERVER_KEY,
  midtransProduction: env.MIDTRANS_IS_PRODUCTION,
  qrisNmid: env.QRIS_NMID,
  whatsappProvider: env.WHATSAPP_PROVIDER,
  fonnteToken: env.FONNTE_TOKEN,
  printerMode: env.PRINTER_MODE,
  printAgentSecret: env.PRINT_AGENT_SECRET,
  mockSecondsPerPage: env.MOCK_PRINT_SECONDS_PER_PAGE,
  companyName: env.COMPANY_NAME,
  seedAdmin: { name: env.SEED_ADMIN_NAME, email: env.SEED_ADMIN_EMAIL, password: env.SEED_ADMIN_PASSWORD },
  cookieName: env.NODE_ENV === 'production' ? '__Host-cetakin_admin' : 'cetakin_admin',
};
