/**
 * Cloudflare Pages Function: teruskan /api dan /socket.io ke backend di Render.
 * Browser tetap melihat satu alamat, jadi cookie login admin (sameSite=strict), CORS, dan socket tetap jalan tanpa diubah.
 * Wajib: Pages → Settings → Variables and Secrets → BACKEND_URL = https://<nama-service>.onrender.com
 */
export async function onRequest({ request, env, next }) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/socket.io/')) return next();
  if (!env.BACKEND_URL) return Response.json({ error: 'BACKEND_URL belum diatur di Cloudflare Pages' }, { status: 500 });
  const req = new Request(new URL(url.pathname + url.search, env.BACKEND_URL), request);
  // IP asli pengunjung untuk rate limit backend; nilai dari klien ditimpa sehingga tidak bisa dipalsukan lewat Pages
  req.headers.set('X-Forwarded-For', request.headers.get('CF-Connecting-IP') ?? '');
  return fetch(req); // termasuk upgrade WebSocket socket.io
}
