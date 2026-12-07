# Deploy: backend di Render, frontend di Cloudflare Pages, printer di PC kiosk

```
HP pelanggan / layar kiosk ──► Cloudflare Pages (web/dist + web/functions/_middleware.js)
                                   │  /api dan /socket.io diteruskan
                                   ▼
                              Render: backend (Dockerfile) ──► Supabase (database)
                                   │  PDF + cek status (PRINTER_MODE=remote)
                                   ▼
                  Cloudflare Tunnel ──► PC kiosk: print agent (port 4100) ──► printer
```

Urutan: **1. Render → 2. Cloudflare Pages → 3. isi PUBLIC_URL → 4. PC kiosk.**

## 1. Backend di Render

1. Push repo ke GitHub.
2. Render Dashboard → **New → Blueprint** → pilih repo. Render membaca `render.yaml`.
3. Isi nilai yang diminta (salin dari `server/.env` yang lama):
   - `DATABASE_URL`, `DIRECT_URL` (Supabase)
   - `JWT_SECRET`, `KIOSK_KEY_PEPPER` (pakai nilai lama agar login & kunci kiosk tetap berlaku)
   - `PUBLIC_URL`: isi sementara `https://contoh.pages.dev`, diganti di langkah 3
   - `MIDTRANS_SERVER_KEY`: kosongkan selama pembayaran masih simulasi
4. Tunggu build selesai (pertama kali ±5–10 menit karena LibreOffice). Cek `https://<service>.onrender.com/api/health` → `{"ok":true}`.
5. Buka service → **Environment** → salin nilai `PRINT_AGENT_SECRET` (dibuat otomatis) untuk langkah 4.

Paket gratis: tidur setelah 15 menit tanpa akses (layar kiosk yang menyala menjaganya tetap bangun), RAM 512 MB,
dan file upload hilang saat restart/deploy. Naikkan ke **Starter** bila konversi DOCX gagal atau untuk operasi harian.

## 2. Frontend di Cloudflare Pages

1. Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git** → pilih repo.
2. Pengaturan build:
   - Root directory: `web`
   - Build command: `npm run build`
   - Build output directory: `dist`
   - Environment variable: `NODE_VERSION` = `22`
3. **Settings → Variables and Secrets** → tambahkan `BACKEND_URL` = `https://<service>.onrender.com` (tanpa `/` di akhir).
4. Deploy ulang setelah menambah variabel (Deployments → Retry deployment).
5. Catat alamatnya, mis. `https://cetakin.pages.dev`. Cek `https://cetakin.pages.dev/api/health` → `{"ok":true}`.

`web/functions/_middleware.js` meneruskan `/api` dan `/socket.io` ke Render, jadi dari sisi browser semuanya satu alamat.

## 3. Sambungkan keduanya

Render → service → **Environment** → `PUBLIC_URL` = alamat Pages (mis. `https://cetakin.pages.dev`) → Save (Render deploy ulang).
QR upload dan link pembayaran memakai alamat ini.

Midtrans (nanti): Notification URL = `https://cetakin.pages.dev/api/payments/midtrans/notification`.

## 4. PC kiosk

1. Copy/clone project ke PC kiosk. Tidak perlu `server/.env` (database tidak diakses dari PC ini).
2. Pastikan printer bisa **Print Test Page** dari Windows dan dijadikan printer default.
3. Jalankan `setup-kiosk.bat`, isi:
   - alamat backend Render
   - alamat Cloudflare Pages
   - `PRINT_AGENT_SECRET` dari langkah 1.5
4. Jalankan `start-kiosk.bat`: tunnel + print agent + layar kiosk.
5. Di Render → **Logs** harus muncul request `POST /api/print-agent` tiap menit. Di jendela "Cetakin Print Agent" muncul
   `✔ Terdaftar di backend ...`.

Nama printer lain dari default: Admin → Kiosks → lokasi `printer:NAMA PRINTER`.
