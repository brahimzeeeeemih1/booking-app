require('./env');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const db = require('./db');

const app = express();
// Express 4 لا يلتقط أخطاء async handlers: نلفّها لتصل لمعالج الأخطاء
for (const m of ['get','post','put','patch','delete']) {
  const orig = app[m].bind(app);
  app[m] = (path, ...handlers) => orig(path, ...handlers.map(h =>
    h.length >= 4 ? h : (req, res, next) => Promise.resolve(h(req, res, next)).catch(next)));
}
const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 32) {
  console.error('JWT_SECRET غير مضبوط أو قصير. انسخ .env.example إلى .env وضع سرا طويلا.');
  if (process.env.NODE_ENV === 'production') process.exit(1);
}
const JWT_SECRET = SECRET || 'dev-only-secret-change-me-please-32chars!';

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
    },
  },
}));
const allowedOrigins = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin(origin, cb) {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return cb(null, true);
    return cb(new Error('CORS not allowed'));
  },
  credentials: true,
}));
app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, '..', 'public')));

const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false });
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'محاولات دخول كثيرة، عاود بعد قليل' } });
const bookingLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
app.use('/api', apiLimiter);

// ---------- helpers ----------
function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  let p = raw.replace(/[\s()-]/g, '');
  if (p.startsWith('+213')) p = '0' + p.slice(4);
  else if (p.startsWith('00213')) p = '0' + p.slice(5);
  if (/^0[567]\d{8}$/.test(p)) return p;          // mobile
  if (/^0[234]\d{7,8}$/.test(p)) return p;         // landline
  return null;
}
const phoneSchema = z.string().transform((v, ctx) => {
  const n = normalizePhone(v);
  if (!n) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'رقم هاتف جزائري غير صحيح' }); return z.NEVER; }
  return n;
});
const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
function toMin(t) { const [h, m] = t.split(':').map(Number); return h * 60 + m; }
function toTime(min) { return String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0'); }
function parseBody(schema, req, res) {
  const r = schema.safeParse(req.body);
  if (!r.success) { res.status(400).json({ error: r.error.issues[0].message }); return null; }
  return r.data;
}
function signToken(user) {
  return jwt.sign({ sub: user.id, businessId: user.business_id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
}
function setAuthCookie(res, token) {
  res.cookie('token', token, {
    httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production',
    maxAge: 7 * 24 * 60 * 60 * 1000, path: '/',
  });
}
function auth(req, res, next) {
  try {
    const payload = jwt.verify(req.cookies.token || '', JWT_SECRET);
    req.user = payload; next();
  } catch { res.status(401).json({ error: 'لازم تسجل الدخول' }); }
}
const TEMPLATE_SERVICES = {
  barbershop: [['قص شعر', 500, 30], ['حلاقة لحية', 300, 20], ['قص + لحية', 700, 45], ['صبغة شعر', 1500, 60], ['تنظيف بشرة', 1000, 40]],
  clinic: [['فحص عام', 2000, 30], ['استشارة', 1500, 20], ['متابعة', 1000, 15]],
};

// ---------- auth ----------
const registerSchema = z.object({
  type: z.enum(['barbershop', 'clinic']),
  name: z.string().trim().min(2).max(80),
  phone: phoneSchema,
  address: z.string().trim().max(160).optional().default(''),
  email: z.string().trim().email().max(120),
  password: z.string().min(8).max(100),
});
app.post('/api/auth/register', loginLimiter, async (req, res) => {
  const data = parseBody(registerSchema, req, res); if (!data) return;
  if (await db.prepare('SELECT id FROM users WHERE email=?').get(data.email.toLowerCase()))
    return res.status(409).json({ error: 'البريد مسجل من قبل' });
  const hash = await bcrypt.hash(data.password, 12);
  const biz = await db.prepare('INSERT INTO businesses(type,name,phone,address) VALUES(?,?,?,?)')
    .run(data.type, data.name, data.phone, data.address);
  const businessId = biz.lastInsertRowid;
  let userId;
  try {
    const user = await db.prepare('INSERT INTO users(business_id,email,password_hash) VALUES(?,?,?)')
      .run(businessId, data.email.toLowerCase(), hash);
    userId = user.lastInsertRowid;
    for (const [n, pr, d] of TEMPLATE_SERVICES[data.type])
      await db.prepare('INSERT INTO services(business_id,name,price_dzd,duration_min) VALUES(?,?,?,?)').run(businessId, n, pr, d);
  } catch (e) {
    await db.prepare('DELETE FROM businesses WHERE id=?').run(businessId).catch(() => {});
    throw e;
  }
  setAuthCookie(res, signToken({ id: userId, business_id: businessId, role: 'owner' }));
  res.status(201).json({ ok: true, businessId });
});

const loginSchema = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(100) });
app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const data = parseBody(loginSchema, req, res); if (!data) return;
  const user = await db.prepare('SELECT * FROM users WHERE email=?').get(data.email.toLowerCase());
  const ok = user && await bcrypt.compare(data.password, user.password_hash);
  if (!ok) return res.status(401).json({ error: 'البريد أو كلمة السر غلط' });
  setAuthCookie(res, signToken(user));
  res.json({ ok: true, businessId: user.business_id });
});
app.post('/api/auth/logout', async (req, res) => { res.clearCookie('token', { path: '/' }); res.json({ ok: true }); });
app.get('/api/me', auth, async (req, res) => {
  const biz = await db.prepare('SELECT * FROM businesses WHERE id=?').get(req.user.businessId);
  res.json({ business: biz });
});

// ---------- public ----------
app.get('/api/businesses', async (req, res) => {
  res.json(await db.prepare('SELECT id,type,name,phone,address,open_time,close_time FROM businesses ORDER BY id DESC').all());
});
app.get('/api/businesses/:id', async (req, res) => {
  const biz = await db.prepare('SELECT * FROM businesses WHERE id=?').get(req.params.id);
  if (!biz) return res.status(404).json({ error: 'المحل غير موجود' });
  biz.services = await db.prepare('SELECT * FROM services WHERE business_id=? AND active=1').all(biz.id);
  biz.staff = await db.prepare('SELECT * FROM staff WHERE business_id=? AND active=1').all(biz.id);
  res.json(biz);
});

async function availability(biz, service, staffId, date) {
  const day = new Date(date + 'T12:00:00').getDay();
  const closed = JSON.parse(biz.closed_days || '[5]');
  if (closed.includes(day)) return [];
  const open = toMin(biz.open_time), close = toMin(biz.close_time);
  const bStart = biz.break_start ? toMin(biz.break_start) : null;
  const bEnd = biz.break_end ? toMin(biz.break_end) : null;
  const taken = await db.prepare(
    `SELECT start_time,end_time FROM bookings WHERE business_id=? AND date=? AND status IN ('pending','confirmed','done')
     AND (staff_id IS ? OR (? IS NULL AND staff_id IS NULL))`
  ).all(biz.id, date, staffId, staffId);
  const slots = [];
  const today = new Date(); const isToday = date === today.toISOString().slice(0, 10);
  const nowMin = today.getHours() * 60 + today.getMinutes();
  for (let t = open; t + service.duration_min <= close; t += 15) {
    const end = t + service.duration_min;
    if (bStart !== null && t < bEnd && end > bStart) continue;
    if (isToday && t <= nowMin) continue;
    if (taken.some(b => t < toMin(b.end_time) && end > toMin(b.start_time))) continue;
    slots.push(toTime(t));
  }
  return slots;
}
app.get('/api/businesses/:id/availability', async (req, res) => {
  const { date, serviceId, staffId } = req.query;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'تاريخ غير صحيح' });
  const biz = await db.prepare('SELECT * FROM businesses WHERE id=?').get(req.params.id);
  const service = await db.prepare('SELECT * FROM services WHERE id=? AND business_id=? AND active=1').get(serviceId, req.params.id);
  if (!biz || !service) return res.status(404).json({ error: 'المحل أو الخدمة غير موجودة' });
  res.json({ slots: await availability(biz, service, staffId ? Number(staffId) : null, date) });
});

const bookingSchema = z.object({
  businessId: z.number().int().positive(),
  serviceId: z.number().int().positive(),
  staffId: z.number().int().positive().nullable().optional().default(null),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time: z.string().regex(timeRe),
  name: z.string().trim().min(2).max(60),
  phone: phoneSchema,
});
app.post('/api/bookings', bookingLimiter, async (req, res) => {
  const data = parseBody(bookingSchema, req, res); if (!data) return;
  const biz = await db.prepare('SELECT * FROM businesses WHERE id=?').get(data.businessId);
  const service = await db.prepare('SELECT * FROM services WHERE id=? AND business_id=? AND active=1').get(data.serviceId, data.businessId);
  if (!biz || !service) return res.status(404).json({ error: 'المحل أو الخدمة غير موجودة' });
  if (data.staffId && !await db.prepare('SELECT id FROM staff WHERE id=? AND business_id=? AND active=1').get(data.staffId, data.businessId))
    return res.status(400).json({ error: 'الموظف غير موجود' });
  if (!(await availability(biz, service, data.staffId, data.date)).includes(data.time))
    return res.status(409).json({ error: 'هذا الوقت محجوز أو غير متاح، اختر وقتا آخر' });
  const end = toTime(toMin(data.time) + service.duration_min);
  const r = await db.prepare(
    'INSERT INTO bookings(business_id,service_id,staff_id,customer_name,customer_phone,date,start_time,end_time) VALUES(?,?,?,?,?,?,?,?)'
  ).run(data.businessId, data.serviceId, data.staffId, data.name, data.phone, data.date, data.time, end);
  res.status(201).json({ ok: true, bookingId: r.lastInsertRowid, endTime: end });
});

app.get('/api/my-bookings', async (req, res) => {
  const phone = normalizePhone(req.query.phone || '');
  if (!phone) return res.status(400).json({ error: 'رقم هاتف جزائري غير صحيح' });
  res.json(await db.prepare(
    `SELECT b.*, biz.name AS business_name, s.name AS service_name, st.name AS staff_name
     FROM bookings b JOIN businesses biz ON biz.id=b.business_id
     JOIN services s ON s.id=b.service_id LEFT JOIN staff st ON st.id=b.staff_id
     WHERE b.customer_phone=? ORDER BY b.date DESC, b.start_time DESC LIMIT 50`
  ).all(phone));
});
app.post('/api/my-bookings/:id/cancel', async (req, res) => {
  const phone = normalizePhone((req.body || {}).phone || '');
  if (!phone) return res.status(400).json({ error: 'رقم هاتف جزائري غير صحيح' });
  const r = await db.prepare(
    "UPDATE bookings SET status='cancelled' WHERE id=? AND customer_phone=? AND status IN ('pending','confirmed')"
  ).run(req.params.id, phone);
  if (!r.changes) return res.status(404).json({ error: 'الحجز غير موجود أو لا يمكن إلغاؤه' });
  res.json({ ok: true });
});

// ---------- admin ----------
app.get('/api/admin/bookings', auth, async (req, res) => {
  const { status, date } = req.query;
  let sql = `SELECT b.*, s.name AS service_name, s.price_dzd, st.name AS staff_name
    FROM bookings b JOIN services s ON s.id=b.service_id LEFT JOIN staff st ON st.id=b.staff_id
    WHERE b.business_id=?`;
  const args = [req.user.businessId];
  if (status) { sql += ' AND b.status=?'; args.push(status); }
  if (date) { sql += ' AND b.date=?'; args.push(date); }
  sql += ' ORDER BY b.date, b.start_time LIMIT 200';
  res.json(await db.prepare(sql).all(...args));
});
app.patch('/api/admin/bookings/:id', auth, async (req, res) => {
  const schema = z.object({ status: z.enum(['pending', 'confirmed', 'cancelled', 'done', 'no_show']) });
  const data = parseBody(schema, req, res); if (!data) return;
  const r = await db.prepare('UPDATE bookings SET status=? WHERE id=? AND business_id=?')
    .run(data.status, req.params.id, req.user.businessId);
  if (!r.changes) return res.status(404).json({ error: 'الحجز غير موجود' });
  res.json({ ok: true });
});
app.get('/api/admin/stats', auth, async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const row = await db.prepare(
    `SELECT COUNT(*) AS total,
      SUM(CASE WHEN date=? THEN 1 ELSE 0 END) AS today,
      SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done
     FROM bookings WHERE business_id=?`
  ).get(today, req.user.businessId);
  res.json(row);
});
const settingsSchema = z.object({
  name: z.string().trim().min(2).max(80), phone: phoneSchema,
  address: z.string().trim().max(160).optional().default(''),
  open_time: z.string().regex(timeRe), close_time: z.string().regex(timeRe),
  break_start: z.string().regex(timeRe).nullable().optional(),
  break_end: z.string().regex(timeRe).nullable().optional(),
  closed_days: z.array(z.number().int().min(0).max(6)).max(7),
});
app.put('/api/admin/settings', auth, async (req, res) => {
  const data = parseBody(settingsSchema, req, res); if (!data) return;
  await db.prepare(`UPDATE businesses SET name=?,phone=?,address=?,open_time=?,close_time=?,break_start=?,break_end=?,closed_days=? WHERE id=?`)
    .run(data.name, data.phone, data.address, data.open_time, data.close_time,
      data.break_start || null, data.break_end || null, JSON.stringify(data.closed_days), req.user.businessId);
  res.json({ ok: true });
});
const serviceSchema = z.object({
  name: z.string().trim().min(2).max(60),
  price_dzd: z.number().int().min(0).max(1000000),
  duration_min: z.number().int().min(5).max(480),
});
app.post('/api/admin/services', auth, async (req, res) => {
  const data = parseBody(serviceSchema, req, res); if (!data) return;
  const r = await db.prepare('INSERT INTO services(business_id,name,price_dzd,duration_min) VALUES(?,?,?,?)')
    .run(req.user.businessId, data.name, data.price_dzd, data.duration_min);
  res.status(201).json({ id: r.lastInsertRowid });
});
app.put('/api/admin/services/:id', auth, async (req, res) => {
  const data = parseBody(serviceSchema.extend({ active: z.boolean().optional() }), req, res); if (!data) return;
  const r = await db.prepare('UPDATE services SET name=?,price_dzd=?,duration_min=?,active=? WHERE id=? AND business_id=?')
    .run(data.name, data.price_dzd, data.duration_min, data.active === false ? 0 : 1, req.params.id, req.user.businessId);
  if (!r.changes) return res.status(404).json({ error: 'الخدمة غير موجودة' });
  res.json({ ok: true });
});
app.delete('/api/admin/services/:id', auth, async (req, res) => {
  await db.prepare('UPDATE services SET active=0 WHERE id=? AND business_id=?').run(req.params.id, req.user.businessId);
  res.json({ ok: true });
});
const staffSchema = z.object({ name: z.string().trim().min(2).max(60), role: z.string().trim().max(40).optional().default('') });
app.post('/api/admin/staff', auth, async (req, res) => {
  const data = parseBody(staffSchema, req, res); if (!data) return;
  const r = await db.prepare('INSERT INTO staff(business_id,name,role) VALUES(?,?,?)')
    .run(req.user.businessId, data.name, data.role);
  res.status(201).json({ id: r.lastInsertRowid });
});
app.delete('/api/admin/staff/:id', auth, async (req, res) => {
  await db.prepare('UPDATE staff SET active=0 WHERE id=? AND business_id=?').run(req.params.id, req.user.businessId);
  res.json({ ok: true });
});
app.get('/api/admin/catalog', auth, async (req, res) => {
  res.json({
    services: await db.prepare('SELECT * FROM services WHERE business_id=? ORDER BY id').all(req.user.businessId),
    staff: await db.prepare('SELECT * FROM staff WHERE business_id=? ORDER BY id').all(req.user.businessId),
  });
});

app.get('/api/health', async (req, res) => res.json({ ok: true }));
app.use('/api', (req, res) => res.status(404).json({ error: 'غير موجود' }));
app.use((err, req, res, next) => { console.error(err.message); res.status(500).json({ error: 'خطأ في الخادم' }); });

if (require.main === module) app.listen(PORT, () => console.log('Booking app listening on port ' + PORT));
module.exports = app;
