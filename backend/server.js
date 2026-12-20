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

// Map, threats and intel come from the database when the scenario tables exist.
async function scenario() {
  const q = async sql => (await pool.query(sql)).rows;
  const found = await q("SELECT to_regclass('threats') AS t");
  if (!found[0].t) return null;
  const [edges, windows, indicators, threats, intel] = await Promise.all([
    q('SELECT id, from_node AS a, to_node AS b, kind, name, length_m AS len FROM edges ORDER BY left(id, 1), right(id, 1), id'),
    q('SELECT id, edge_id AS edge, x::float8, y::float8, fire_probability::float8 AS p FROM windows ORDER BY id'),
    q('SELECT id, label, prior_a AS a, prior_b AS b FROM indicators'),
    q(`SELECT id, letter AS g, title, edge_ids AS edges, x, y, indicator AS ind, severity::float8 AS sev,
         probability::float8 AS prob, confidence::float8 AS conf, source AS src, freshness_min AS fresh, why, action AS act
       FROM threats ORDER BY array_position(ARRAY['snipe','barrel','door','obs','drone'], id), id`),
    q('SELECT text, category, threat_id FROM intel_items ORDER BY id')
  ]);
  const code = { noise: 'n', outside: 'o', expired: 'x' };
  return { edges, windows, indicators, threats, intel: intel.map(i => [i.text, i.threat_id ?? code[i.category]]) };
}

async function handle(req, res) {
  const path = req.url.split('?')[0];
  if (req.method === 'OPTIONS') return send(res, 204);
  if (req.method === 'GET' && path === '/health') {
    await pool.query('SELECT 1');
    return send(res, 200, { ok: true });
  }
  if (req.method === 'GET' && path === '/api/scenario') {
    const data = await scenario();
    return data ? send(res, 200, data) : send(res, 404, { error: 'no scenario' });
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
