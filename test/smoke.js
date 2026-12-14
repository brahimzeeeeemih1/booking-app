// Smoke test: يشغل الخادم على منفذ مؤقت وقاعدة مؤقتة ويختبر التدفقات الأساسية
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = 3457;
const BASE = `http://127.0.0.1:${PORT}`;
const dbFile = path.join(os.tmpdir(), 'booking-smoke-' + Date.now() + '.db');
let cookie = '';
let failures = 0;
function check(name, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
async function req(method, url, body, useCookie = false) {
  const r = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(useCookie && cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = r.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  return { status: r.status, headers: r.headers, data: await r.json().catch(() => ({})) };
}
async function waitUp() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not start');
}
(async () => {
  const srv = spawn('node', ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DB_PATH: dbFile, JWT_SECRET: 'smoke-test-secret-at-least-32-chars-long!!', NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    await waitUp();
    // future date, not Friday
    const d = new Date(); d.setDate(d.getDate() + 3);
    while (d.getDay() === 5) d.setDate(d.getDate() + 1);
    const date = d.toISOString().slice(0, 10);

    const reg = await req('POST', '/api/auth/register', {
      type: 'barbershop', name: 'صالون الاختبار', phone: '0550 12 34 56',
      address: 'عين الملح', email: 'owner@test.dz', password: 'secret123',
    });
    check('تسجيل محل', reg.status === 201, JSON.stringify(reg.data));
    const bizId = reg.data.businessId;

    const badPhone = await req('POST', '/api/auth/register', {
      type: 'clinic', name: 'عيادة', phone: 'مبن123', email: 'x@test.dz', password: 'secret123',
    });
    check('رفض رقم فيه حروف', badPhone.status === 400);

    const biz = await req('GET', '/api/businesses/' + bizId);
    check('خدمات جاهزة', biz.data.services && biz.data.services.length === 5);
    const svc = biz.data.services[0];

    const avail = await req('GET', `/api/businesses/${bizId}/availability?date=${date}&serviceId=${svc.id}`);
    check('أوقات متاحة', avail.data.slots && avail.data.slots.length > 0, (avail.data.slots || []).slice(0, 3).join(','));
    const slot = avail.data.slots[0];

    const book = await req('POST', '/api/bookings', {
      businessId: bizId, serviceId: svc.id, staffId: null, date, time: slot,
      name: 'زبون اختبار', phone: '+213 660 12 34 56',
    });
    check('حجز ناجح', book.status === 201, JSON.stringify(book.data));

    const dup = await req('POST', '/api/bookings', {
      businessId: bizId, serviceId: svc.id, staffId: null, date, time: slot,
      name: 'زبون آخر', phone: '0770123456',
    });
    check('منع الحجز المزدوج', dup.status === 409);

    const mine = await req('GET', '/api/my-bookings?phone=' + encodeURIComponent('0660123456'));
    check('حجوزاتي بالهاتف', mine.data.length === 1 && mine.data[0].id === book.data.bookingId);

    const cancel = await req('POST', `/api/my-bookings/${book.data.bookingId}/cancel`, { phone: '0660123456' });
    check('إلغاء بالهاتف', cancel.status === 200);

    const rebook = await req('POST', '/api/bookings', {
      businessId: bizId, serviceId: svc.id, staffId: null, date, time: slot,
      name: 'زبون آخر', phone: '0770123456',
    });
    check('إعادة حجز بعد الإلغاء', rebook.status === 201);

    const admin = await req('GET', '/api/admin/bookings', null, true);
    check('لوحة الإدارة', admin.status === 200 && admin.data.length === 2);

    const patch = await req('PATCH', '/api/admin/bookings/' + rebook.data.bookingId, { status: 'confirmed' }, true);
    check('تأكيد من الإدارة', patch.status === 200);

    const noAuth = await req('GET', '/api/admin/bookings');
    check('الإدارة محمية بلا دخول', noAuth.status === 401);

    let last;
    for (let i = 0; i < 12; i++) last = await req('POST', '/api/auth/login', { email: 'owner@test.dz', password: 'wrong-pass' });
    check('حد محاولات الدخول', last.status === 429, 'status=' + last.status);
    check('ترويسات حد المعدل', !!last.headers.get('ratelimit-limit') || !!last.headers.get('x-ratelimit-limit'));

    const home = await fetch(BASE + '/');
    const html = await home.text();
    check('الواجهة العربية RTL', html.includes('dir="rtl"') && html.includes('inputmode="tel"'));
    check('ترويسات Helmet', !!home.headers.get('x-content-type-options'));
  } finally {
    srv.kill();
    for (const suffix of ['', '-wal', '-shm']) try { fs.unlinkSync(dbFile + suffix); } catch {}
  }
  console.log(failures ? `\n${failures} فشل` : '\nكل الاختبارات نجحت');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
