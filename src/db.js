// قاعدة البيانات: Turso/libSQL (SQLite سحابي دائم) عند ضبط TURSO_DATABASE_URL
// — وهو المطلوب على Vercel لأن دوال serverless بلا قرص دائم —
// وإلا SQLite محلي (node:sqlite) للتطوير وRender.
const fs = require('fs');
const path = require('path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS businesses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK(type IN ('barbershop','clinic')),
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  address TEXT DEFAULT '',
  open_time TEXT NOT NULL DEFAULT '09:00',
  close_time TEXT NOT NULL DEFAULT '18:00',
  break_start TEXT DEFAULT '12:00',
  break_end TEXT DEFAULT '13:00',
  closed_days TEXT NOT NULL DEFAULT '[5]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price_dzd INTEGER NOT NULL DEFAULT 0,
  duration_min INTEGER NOT NULL DEFAULT 30,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  service_id INTEGER NOT NULL REFERENCES services(id),
  staff_id INTEGER REFERENCES staff(id),
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','cancelled','done','no_show')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bookings_lookup ON bookings(business_id, date, staff_id, status);
CREATE INDEX IF NOT EXISTS idx_bookings_phone ON bookings(customer_phone);
`;

let execute;
let ready;

if (process.env.TURSO_DATABASE_URL) {
  const { createClient } = require('@libsql/client');
  const client = createClient({
    url: process.env.TURSO_DATABASE_URL,
    authToken: process.env.TURSO_AUTH_TOKEN || undefined,
  });
  execute = async (sql, args) => {
    const r = await client.execute({ sql, args: args.map(a => (a === undefined ? null : a)) });
    return {
      rows: r.rows.map(row => ({ ...row })),
      lastInsertRowid: r.lastInsertRowid != null ? Number(r.lastInsertRowid) : 0,
      rowsAffected: r.rowsAffected,
    };
  };
  ready = (async () => {
    for (const stmt of SCHEMA.split(';').map(s => s.trim()).filter(Boolean)) {
      await client.execute(stmt);
    }
  })();
} else {
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'booking.db');
  const finalPath = process.env.VERCEL && !process.env.DB_PATH ? '/tmp/booking.db' : dbPath;
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  const raw = new DatabaseSync(finalPath);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  raw.exec(SCHEMA);
  execute = async (sql, args) => {
    const stmt = raw.prepare(sql);
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: stmt.all(...args), lastInsertRowid: 0, rowsAffected: 0 };
    const r = stmt.run(...args);
    return { rows: [], lastInsertRowid: Number(r.lastInsertRowid), rowsAffected: Number(r.changes) };
  };
  ready = Promise.resolve();
}

const db = {
  ready,
  prepare(sql) {
    return {
      get: async (...args) => { await ready; return (await execute(sql, args)).rows[0]; },
      all: async (...args) => { await ready; return (await execute(sql, args)).rows; },
      run: async (...args) => {
        await ready;
        const r = await execute(sql, args);
        return { lastInsertRowid: r.lastInsertRowid, changes: r.rowsAffected };
      },
    };
  },
};

module.exports = db;
