// TIES backend: stores mock field reports. The API is public, so every field is validated.
const http = require('http');
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
pool.on('error', e => console.error(e.message));

const STATUSES = ['clean', 'confirmed', 'bypass', 'contact', 'unchecked'];
const MAX_BODY = 32 * 1024, MAX_BATCH = 100, KEEP = 1000;

const valid = r => r && typeof r === 'object' &&
  /^[a-z0-9]{6,20}$/.test(r.id) &&
  Number.isSafeInteger(r.t) && r.t > 0 && r.t < Date.now() + 864e5 &&
  /^[A-Za-z0-9_-]{1,24}$/.test(r.th) &&
  STATUSES.includes(r.st) &&
  (r.rt == null || /^[A-Za-z0-9_-]{1,12}$/.test(r.rt));

function send(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store'
  });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on('end', () => size > MAX_BODY ? reject(new Error('too large')) : resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handle(req, res) {
  const path = req.url.split('?')[0];
  if (req.method === 'OPTIONS') return send(res, 204);
  if (req.method === 'GET' && path === '/health') {
    await pool.query('SELECT 1');
    return send(res, 200, { ok: true });
  }
  if (path !== '/api/reports') return send(res, 404, { error: 'not found' });

  if (req.method === 'GET') {
    const { rows } = await pool.query('SELECT id, t, th, st, rt FROM reports ORDER BY t DESC LIMIT 500');
    return send(res, 200, { reports: rows.reverse().map(r => ({ ...r, t: Number(r.t) })) });
  }
  if (req.method === 'POST') {
    let list;
    try { list = JSON.parse(await readBody(req)).reports; } catch { return send(res, 400, { error: 'bad body' }); }
    if (!Array.isArray(list) || list.length > MAX_BATCH || !list.every(valid)) return send(res, 400, { error: 'bad reports' });
    for (const r of list) {
      await pool.query('INSERT INTO reports (id, t, th, st, rt) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING',
        [r.id, r.t, r.th, r.st, r.rt ?? null]);
    }
    await pool.query('DELETE FROM reports WHERE id IN (SELECT id FROM reports ORDER BY t DESC OFFSET $1)', [KEEP]);
    return send(res, 200, { ok: true, count: list.length });
  }
  return send(res, 405, { error: 'method not allowed' });
}

pool.query('CREATE TABLE IF NOT EXISTS reports (id text PRIMARY KEY, t bigint NOT NULL, th text NOT NULL, st text NOT NULL, rt text)')
  .then(() => {
    http.createServer((req, res) => {
      handle(req, res).catch(e => { console.error(e.message); send(res, 500, { error: 'server error' }); });
    }).listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('TIES backend up'));
  })
  .catch(e => { console.error(e.message); process.exit(1); });
