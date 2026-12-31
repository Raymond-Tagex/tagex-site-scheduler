#!/usr/bin/env node
// Reads the whole stock list from Airtable and from Postgres and prints every difference. Reads only.
//
//   node scripts/compare-stock-stores.js
//
// Needs AIRTABLE_PAT and DATABASE_URL. The delivery app's script of the same name asks the searches too.
'use strict';

const at = require('../api/_lib/airtable.js');
const db = require('../api/_lib/db.js');
const stock = require('../api/_lib/stock-pg.js');
const [[ITEMS, T]] = Object.entries(require('../api/_lib/stock-schema.js'));
// Blank here, 0 on Airtable, when no supplier has a price: known and wanted.
const ZERO_IS_BLANK = new Set(['Lowest Supplier Price', 'Highest Supplier Price', 'Average Supplier Price']);
const same = (n, x, y) => (ZERO_IS_BLANK.has(n) && !x && !y)
  || (typeof x === 'number' && typeof y === 'number' ? Math.abs(x - y) <= 1e-6 * Math.max(1, Math.abs(x)) : JSON.stringify(x) === JSON.stringify(y));

(async () => {
  const from = async (source) => {
    const s = Date.now();
    process.env.STOCK_DATA_SOURCE = source;
    const r = await at.list(stock.BASE_ID, ITEMS, { fields: Object.keys(T.fields) });
    console.log(`${source}: ${r.length} items, ${Date.now() - s} ms, ${(JSON.stringify(r).length / 1e6).toFixed(1)} MB`);
    return r;
  };
  const a = await from('airtable');
  const p = new Map((await from('postgres')).map((r) => [r.id, r]));
  const out = [];
  for (const r of a) {
    const o = p.get(r.id);
    if (!o) { out.push(`${r.id} only on Airtable`); continue; }
    p.delete(r.id);
    for (const n of Object.keys(T.fields)) if (!same(n, r.fields[n], o.fields[n])) out.push(`${r.id} ${n}: ${JSON.stringify(r.fields[n])} / ${JSON.stringify(o.fields[n])}`);
  }
  for (const id of p.keys()) out.push(`${id} only on Postgres`);
  out.slice(0, 20).forEach((x) => console.log('  ' + x));
  console.log(out.length ? `${out.length} difference(s)` : 'No differences.');
  await db.end();
  process.exit(out.length ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
