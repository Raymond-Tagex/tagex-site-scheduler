#!/usr/bin/env node
// The stock list on Postgres (api/_lib/stock-pg.js), through the REAL api/at.js handler.
//
//   node test/verify-stock-pg.js
//
// Real: at.js, airtable.js, stock-pg.js, stock-formula.js, permissions.js, tables.js, and a throw-away Postgres (PGlite) built
// from the same migrations as Neon (test/pg, copied from C:\Projects\tagex-db). Every query runs as app_scheduler, the
// role it has on Neon, so a missing grant fails here. Stubbed: the session and the audit writer. Any call to the
// internet fails the test.
'use strict';

const fs = require('fs');
const path = require('path');
const api = (m) => path.join(__dirname, '..', 'api', m);
process.env.AUTH_MODE = 'session';
process.env.STOCK_DATA_SOURCE = 'postgres';
delete process.env.AIRTABLE_PAT;

let failed = 0;
let passed = 0;
function t(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++; else failed++;
  console.log((ok ? '  \x1b[32mpass\x1b[0m  ' : '  \x1b[31mFAIL\x1b[0m  ') + label
    + (ok ? '' : '\n        expected ' + JSON.stringify(expected) + '\n        got      ' + JSON.stringify(actual)));
}
const OUTSIDE = [];
global.fetch = async (u) => { OUTSIDE.push(String(u)); throw new Error('no internet in tests: ' + u); };

let WHO = null;
const stub = (file, exports) => { const id = require.resolve(api(file)); require.cache[id] = { id, filename: id, loaded: true, exports }; };
stub('_lib/session.js', { async authenticate() { return WHO; }, clientIp: () => '127.0.0.1', userAgent: () => 'x', mustEnrolMfa: () => false, markSessionTouchedRestricted: async () => {} });
stub('_lib/audit.js', { audit: () => {}, auditNow: async () => {}, auditFieldChanges: async () => {} });

const db = require(api('_lib/db.js'));
const at = require(api('_lib/airtable.js'));
const stock = require(api('_lib/stock-pg.js'));
const P = require(api('_lib/permissions.js'));
const handler = require(api('at.js'));
const STK = stock.BASE_ID;
const ITEMS = 'tblunrbqwZld0rO1J';

async function call(who, body) {
  WHO = who;
  const res = { statusCode: 200, setHeader() {}, getHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, send(s) { return this.end(s); },
    end(s) { if (s && !this.body) { try { this.body = JSON.parse(s); } catch (e) { this.body = s; } } return this; } };
  await handler({ method: 'POST', headers: {}, body, socket: {} }, res);
  return { code: res.statusCode, body: res.body || {} };
}
const refused = async (p) => { try { await p; return 'allowed'; } catch (e) { return [e.name || 'Error', e.status || e.code]; } };
const person = (perms, isAdmin) => ({ ok: true, email: 'who@example.test', userRecordId: 'recUSER0000000000', sid: 'sid-' + Math.random(),
  user: { Email: 'who@example.test', Status: 'Active', 'Record Scope': 'All Records' },
  role: { 'Role Name': isAdmin ? 'Admin' : 'Test', 'Default Record Scope': 'All Records', 'Can Manage Users': !!isAdmin },
  perms: P.effectivePermissions(JSON.stringify(perms), null) });
const admin = person({ stock_items: { view: true, create: true, edit: true, delete: true, export: true } }, true);
const tech = person({ stock_items: { view: true, fields: { deny_read: ['Unit Cost'] } } });
const nobody = person({ job_cards: { view: true } });

(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');
  const pg = await PGlite.create();
  const dir = path.join(__dirname, 'pg', 'migrations');
  for (const f of fs.readdirSync(dir).sort()) await pg.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  for (const c of JSON.parse(fs.readFileSync(path.join(__dirname, 'pg', 'choices.json'), 'utf8'))) {
    await pg.query('insert into tagex.choices (schema_name, table_name, column_name, value, sort, active) values ($1,$2,$3,$4,$5,$6)',
      ['stock', c.table_name, c.column_name, c.value, c.sort, c.active]);
  }
  const F = stock.baseSchema && require(api('_lib/stock-schema.js'))[ITEMS].fields;
  const col = (n) => F[n][3];
  const add = async (code, name, unit, price) => (await pg.query(`insert into stock.items (${['Palladium Stock Code', 'Product Name', 'Unit of Measure', 'Selling Price'].map(col).join(', ')})
    values ($1,$2,$3,$4) returning rec_id`, [code, name, unit, price])).rows[0].rec_id;
  const a = await add('KC3E-110', '10-POLE "contactor" 50%', 'Each', 1200.5);
  const b = await add('pl95', '2-POLE breaker', 'Each', null);
  await pg.query(`update stock.items set ${col('Inventory Unit Cost')} = 77 where rec_id = $1`, [a]);
  const server = new PGLiteSocketServer({ db: pg, port: 0, host: '127.0.0.1' });
  await server.start();
  db.configure(`postgres://postgres:postgres@127.0.0.1:${server.server.address().port}/postgres`, { role: 'app_scheduler', max: 1 });

  console.log('\nthe spares picker (loadStock in mod-scheduler.js)');
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'mod-scheduler.js'), 'utf8');
  t('it still asks for the whole list, as tested here', src.includes("TX.list('STK','stock_items',{pageSize:100})"), true);
  const ask = { op: 'list', base: 'STK', table: 'stock_items' };
  const all = await call(admin, { ...ask, params: { pageSize: 100 } });
  t('every item comes back', [all.code, (all.body.records || []).map((r) => r.id).sort()], [200, [a, b].sort()]);
  const one = (all.body.records || []).find((r) => r.id === a) || { fields: {} };
  t('code, name, unit and price as Airtable gave them', ['Palladium Stock Code', 'Product Name', 'Unit of Measure', 'Selling Price'].map((n) => one.fields[n]),
    ['KC3E-110', '10-POLE "contactor" 50%', 'Each', 1200.5]);
  const seen = await call(tech, { ...ask, params: { pageSize: 100 } });
  t('a role denied Unit Cost gets the list without a price', [seen.code, seen.body.records.length, seen.body.records.some((r) => 'Selling Price' in r.fields)], [200, 2, false]);
  t('a role without the module gets nothing', [(await call(nobody, ask)).code, (await call(nobody, ask)).body.records], [403, undefined]);
  t('nor does the O&M base answer for stock', (await call(admin, { ...ask, base: 'OM' })).code !== 200, true);

  // Raymond, 31 Dec 2026: Technician / Field (Default Record Scope "Assigned Only") saw no stock at all.
  const field = person({ stock_items: { view: true, fields: { deny_read: ['Unit Cost'], deny_write: ['Unit Cost'] } } });
  field.role['Default Record Scope'] = 'Assigned Only'; delete field.user['Record Scope'];
  const list = { op: 'list', base: 'STK', table: 'stock_items' };
  const theirs = await call(field, { ...list, params: {} });
  t('a technician sees the whole stock list', [theirs.code, (theirs.body.records || []).length], [200, (await at.list(STK, ITEMS, {})).length]);
  const money = ['Inventory Unit Cost', 'Selling Price', 'Last Purchase Price', 'Preferred Supplier Price', 'Lowest Supplier Price', 'Highest Supplier Price', 'Average Supplier Price',
    'PA Price', 'ROMOR Price', 'Century Price', 'PA Price Safe', 'ROMOR Price Safe', 'Century Price Safe', 'PA Price/Unit', 'ROMOR Price/Unit', 'Century Price/Unit', 'Mark-up %', 'Margin %'];
  t('every price field there is, is on the hidden list', Object.keys(require(api('_lib/stock-schema.js'))[ITEMS].fields).filter((n) => /price|cost|mark-up|margin/i.test(n)
    && !/Updated$/.test(n) && !money.includes(n)), []);
  const costly = theirs.body.records.flatMap((r) => Object.keys(r.fields)).filter((n) => money.includes(n));
  t('with no price or cost on it', costly, []);
  t('though the items have them', (await at.list(STK, ITEMS, {})).some((r) => r.fields['Inventory Unit Cost'] && r.fields['Selling Price']), true);
  t('nor can a cost be searched for or sorted by', [(await call(field, { ...list, params: { filterByFormula: '{Inventory Unit Cost} > 1' } })).code >= 400,
    (await call(field, { ...list, params: { sort: [{ field: 'Inventory Unit Cost' }] } })).code >= 400], [true, true]);
  t('and nothing on it can be changed', (await call(field, { op: 'update', base: 'STK', table: 'stock_items', id: theirs.body.records[0].id, recordId: theirs.body.records[0].id, fields: { 'Bin Number': 'X' } })).code, 403);

  console.log('\nsearching and reading');
  const codes = async (f) => (await at.list(STK, ITEMS, { filterByFormula: f, fields: ['Palladium Stock Code'] })).map((r) => r.fields['Palladium Stock Code']);
  t('code, whatever the case', await codes('UPPER({Palladium Stock Code}) = "PL95"'), ['pl95']);
  t('a value is a value, never a command', await codes(`{Product Name} = "x' or 1=1 --"`), []);
  t('a formula it does not know is refused', await refused(codes('REGEX_MATCH({Product Name}, "a")')), ['AirtableError', 422]);
  t('names sort by the numbers in them', (await at.list(STK, ITEMS, { sort: [{ field: 'Product Name' }] })).map((r) => r.id), [b, a]);
  t('at most what is asked for', (await at.list(STK, ITEMS, { maxRecords: 1 })).length, 1);
  t('one item by its id', (await at.get(STK, ITEMS, b)).fields['Palladium Stock Code'], 'pl95');
  t('an unknown one is a 404', await refused(at.get(STK, ITEMS, 'recNOSUCH00000000')), ['AirtableError', 404]);
  t('the fields describe themselves, choices and all', [(await at.baseSchema(STK))[ITEMS].fields['Unit of Measure'].options.choices.length > 0, Object.keys(await at.baseSchema(STK))], [true, [ITEMS]]);

  console.log('\nit only reads');
  const no = ['AirtableError', 403];
  t('create', await refused(at.create(STK, ITEMS, [{ 'Product Name': 'x' }])), no);
  t('update', await refused(at.update(STK, ITEMS, a, { 'Product Name': 'x' })), no);
  t('delete', await refused(at.destroy(STK, ITEMS, a)), no);
  t('an Admin through the proxy too', (await call(admin, { op: 'update', base: 'STK', table: 'stock_items', id: a, recordId: a, fields: { 'Product Name': 'x' } })).code >= 400, true);
  for (const sql of [`update stock.items set ${col('Product Name')} = 'x'`, 'delete from stock.items', 'insert into stock.items default values', 'select * from stock.other_requests', 'select * from rma.units']) {
    t('the database itself refuses: ' + sql.slice(0, 40), await refused(db.tx(null, (q) => q.unsafe(sql))), ['PostgresError', '42501']);
  }
  t('nothing changed', (await at.get(STK, ITEMS, a)).fields['Product Name'], '10-POLE "contactor" 50%');

  console.log('\nthe switch');
  t('no call went to the internet', OUTSIDE, []);
  t('other bases still go to Airtable', [stock.owns('appSOMETHINGELSE0'), stock.owns(STK)], [false, true]);
  for (const v of ['airtable', '']) {
    process.env.STOCK_DATA_SOURCE = v;
    process.env.AIRTABLE_PAT = 'test';
    OUTSIDE.length = 0;
    await refused(at.list(STK, ITEMS, {}));
    t(`"${v}": stock is asked of Airtable`, OUTSIDE.length === 1 && OUTSIDE[0].startsWith(`https://api.airtable.com/v0/${STK}/${ITEMS}`), true);
  }
  await db.end();
  process.env.STOCK_DATA_SOURCE = 'postgres';
  await server.stop();
  t('a database that does not answer is an error, not an empty list', await refused(at.list(STK, ITEMS, {})), ['AirtableError', 503]);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(1); });
