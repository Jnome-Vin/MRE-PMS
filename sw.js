// Service worker: เก็บไฟล์แอปไว้ในเครื่องเพื่อเปิดใช้งานได้แม้ไม่มีอินเทอร์เน็ต
// มีเน็ต → ดึงไฟล์ล่าสุดจาก server เสมอ (ได้เวอร์ชันใหม่ทันที) / ไม่มีเน็ตหรือช้าเกิน 4 วินาที → ใช้ไฟล์ในเครื่อง
// เมื่อแก้ไฟล์ในแอป ให้เปลี่ยน VERSION ด้วย
const VERSION = 'reapms-8ab831b8-v1.6.9-2701021700';
const SHELL = [
  './', 'index.html', 'site.js', 'js/core/layout.js', 'js/core/security.js', 'js/core/access.js', 'js/modules/audit.js', 'js/modules/lock.js', 'manifest.webmanifest', 'icons/icon.svg', 'css/app.css', 'assets/logo.png', 'assets/brand-logo.png', 'assets/signature.png', 'assets/payment-qr.png', 'assets/bank-card.png',
  'assets/nav/dashboard.png', 'assets/nav/floorplan.png', 'assets/nav/parking.png', 'assets/nav/billing.png', 'assets/nav/tenants.png', 'assets/nav/reports.png', 'assets/nav/users.png',
  'js/main.js', 'js/core/config.js', 'js/core/ui.js', 'js/core/db.js', 'js/core/api.js', 'js/core/auth.js',
  'js/core/sync.js', 'js/core/model.js', 'js/core/docs.js', 'js/core/slip.js', 'js/core/idcard.js', 'js/core/cert.js', 'js/modules/moveinpay.js', 'js/core/print.js', 'js/core/printframe.js', 'js/core/incomeReport.js', 'js/core/incomeFull.js', 'js/core/zip.js', 'js/core/contract.js', 'js/core/imgedit.js', 'js/core/meter.js', 'js/data/seed.js',
  'js/modules/login.js', 'js/modules/dashboard.js', 'js/modules/floorplan.js', 'js/modules/parking.js',
  'js/modules/billing.js', 'js/modules/tenants.js', 'js/modules/reports.js', 'js/modules/birthdays.js', 'js/modules/users.js', 'js/modules/settings.js', 'js/modules/contract.js',
];

// GitHub Pages เก็บไฟล์เก่าไว้ที่ server ปลายทางได้ถึง 10 นาที → ใส่เลขรุ่นต่อท้าย URL เพื่อให้ได้ไฟล์ตรงรุ่นเสมอ ไม่ปนรุ่นเก่า
const fresh = u => { const x = new URL(u, self.registration.scope); x.searchParams.set('v', VERSION); return x.href; };
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(SHELL.map(async u => {
    const res = await fetch(fresh(u), { cache: 'reload' });
    if (!res.ok) throw new Error(u + ' ' + res.status);
    await c.put(u, res);
  }))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k.startsWith('reapms-8ab831b8-')   /* ล้างเฉพาะแคชของ MRE ไม่แตะแอปอื่นที่อยู่โดเมนเดียวกัน */).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.hostname.endsWith('google.com') || url.hostname.endsWith('googleusercontent.com')) return;  // API ไม่แคช
  const same = url.origin === location.origin;
  if (!same && !url.hostname.includes('fonts.') && url.hostname !== 'cdn.jsdelivr.net') return;   // ฟอนต์ + ตัวอ่าน QR (jsQR) เก็บไว้ใช้ตอน offline
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      const res = await Promise.race([
        same ? fetch(fresh(e.request.url), { cache: 'no-cache' }) : fetch(e.request),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
      ]);
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    } catch {
      return (await cache.match(e.request, { ignoreSearch: true })) || (await caches.match(e.request, { ignoreSearch: true })) || Response.error();
    }
  })());
});
