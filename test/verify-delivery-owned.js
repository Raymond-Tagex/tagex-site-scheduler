#!/usr/bin/env node
// The delivery app's tables are read here and never written (Raymond, 10 Dec 2026).
//
//   node test/verify-delivery-owned.js
//
// A stock request is raised from a ticket or job card by opening the delivery app, whose server holds
// the SR - PS - DN - BOM rules; this proxy holds none of them. So /api/at refuses every create, update
// and delete on those tables, for every role -- an Admin with every right included -- before any role
// is consulted, and audits the refusal. Reads go through the role's rules as before.
//
// Real: at.js, permissions.js, tables.js, guards.js, http.js. Stubbed: Airtable, the session, the audit.

'use strict';

const path = require('path');
const api = (m) => path.join(__dirname, '..', 'api', m);
process.env.AUTH_MODE = 'session';

let bad = 0, n = 0;
const t = (name, got, want) => {
  n++;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log((ok ? '  \x1b[32mpass\x1b[0m  ' : '  \x1b[31mFAIL\x1b[0m  ') + name
    + (ok ? '' : '\n          got  ' + JSON.stringify(got) + '\n          want ' + JSON.stringify(want)));
};

let WRITES = [], READS = [];
const REC = { id: 'recSTOCKREQ000001', createdTime: '2026-12-10T08:00:00.000Z',
  fields: { 'Request Number': 'SR-2026-00031', 'Request Status': 'Requested' } };
const stub = (file, exports) => {
  const id = require.resolve(api(file));
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('_lib/airtable.js', {
  AirtableError: class extends Error {},
  COMPUTED_TYPES: new Set(),
  async get(b, tb, id) { READS.push(tb); return JSON.parse(JSON.stringify(REC)); },
  async list(b, tb) { READS.push(tb); return [JSON.parse(JSON.stringify(REC))]; },
  async update(b, tb, id, fields) { WRITES.push(['update', tb]); return { id, fields }; },
  async destroy(b, tb, id) { WRITES.push(['destroy', tb]); return { id }; },
  async create(b, tb, rows) { WRITES.push(['create', tb]); return [{ id: 'recNEW00000000000', fields: rows[0] }]; },
  async findOne() { return null; },
  async fieldMaps() { return { idToName: {}, nameToId: {} }; },
  async validateAgainstSchema() { return { ok: true }; },
  async tableSchema() { return null; },
  async baseSchema() { return null; },
});
let WHO = null;
stub('_lib/session.js', {
  async authenticate() { return WHO; }, clientIp: () => '127.0.0.1', userAgent: () => 'verify',
  mustEnrolMfa: () => false, markSessionTouchedRestricted: async () => {},
});
let AUDIT = [];
stub('_lib/audit.js', { audit: (e) => AUDIT.push(e), auditNow: async (e) => { AUDIT.push(e); },
  auditFieldChanges: async () => {} });

const T = require(api('_lib/tables.js'));
const P = require(api('_lib/permissions.js'));
const handler = require(api('at.js'));

const ALL = { view: true, create: true, edit: true, delete: true, export: true };
const OWNED = ['stock_requests', 'tagex_bom', 'picking_slips', 'picking_slip_items', 'delivery_notes', 'delivery_lines', 'signatures'];
const perms = {}; OWNED.concat('job_cards').forEach((m) => { perms[m] = ALL; });
WHO = { ok: true, email: 'admin@example.test', userRecordId: 'recUSER0000000000', sid: 'sid-admin',
  user: { Email: 'admin@example.test', Status: 'Active', 'Record Scope': 'All Records' },
  role: { 'Role Name': 'Admin / Director', 'Default Record Scope': 'All Records' },
  perms: P.effectivePermissions(JSON.stringify(perms), null) };

const call = async (body) => {
  const res = { code: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; },
    send(b) { this.body = JSON.parse(b); return this; }, end() { return this; } };
  await handler({ method: 'POST', body, headers: {}, url: '/api/at' }, res);
  return res;
};

(async () => {
  console.log('\n\x1b[1mTHE DELIVERY APP\'S TABLES ARE NEVER WRITTEN HERE\x1b[0m');
  t('the list is the paper trail and its BOMs', [...T.DELIVERY_OWNED].sort(), OWNED.slice().sort());
  for (const table of OWNED) {
    WRITES = []; AUDIT = [];
    const r = [
      await call({ op: 'create', base: 'OM', table, fields: { Notes: 'x' } }),
      await call({ op: 'update', base: 'OM', table, recordId: REC.id, fields: { Notes: 'x' } }),
      await call({ op: 'delete', base: 'OM', table, recordId: REC.id }),
    ];
    t(table + ': create, update and delete refused, even for a role with every right',
      r.map((x) => [x.code, x.body && x.body.reason]), [[403, 'written_in_delivery_app'], [403, 'written_in_delivery_app'], [403, 'written_in_delivery_app']]);
    t(table + ': nothing reaches Airtable, and each refusal is audited',
      [WRITES.length, AUDIT.filter((a) => a.result === 'Denied' && a.denialReason === 'written_in_delivery_app').map((a) => a.action)],
      [0, ['Create', 'Update', 'Delete']]);
  }

  console.log('\n\x1b[1mREADING THEM IS UNCHANGED\x1b[0m');
  READS = [];
  let r = await call({ op: 'list', base: 'OM', table: 'stock_requests', params: { fields: ['Request Number', 'Request Status'] } });
  t('a stock request list is read under the role', [r.code, (r.body.records || []).map((x) => x.fields['Request Number'])], [200, ['SR-2026-00031']]);
  r = await call({ op: 'get', base: 'OM', table: 'tagex_bom', recordId: REC.id });
  t('a BOM is read by id', r.code, 200);
  WHO = { ...WHO, perms: P.effectivePermissions(JSON.stringify({ job_cards: ALL }), null) };
  r = await call({ op: 'list', base: 'OM', table: 'stock_requests' });
  t('a role without stock_requests may not read them', r.code >= 400 && r.code < 500, true);

  console.log('\n\x1b[1mO&M ONLY\x1b[0m');
  t('the stock request and BOM tables are not mirrored to RES',
    [T.resolve('RES', 'stock_requests').ok, T.resolve('RES', 'tagex_bom').ok, T.resolve('OM', 'stock_requests').ok], [false, false, true]);
  t('nor named in C&I here', T.resolve('CI', 'stock_requests').ok, false);

  console.log('\n' + (bad ? '\x1b[31m\x1b[1m  ' + bad + ' FAILED\x1b[0m, ' : '  ') + (n - bad) + ' passed');
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
