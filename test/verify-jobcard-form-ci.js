#!/usr/bin/env node
// /api/jobcard-form for a C&I job card (Raymond, 7 Dec 2026: "Make the job card form print for C&I
// too"). The real handler, the real permission rules and the real form layout; Airtable, the
// session, the audit log and the attachment upload are stubbed.
//
// What it pins down:
//   - a C&I card prints, and is filed in C&I's Documents, linked to the card;
//   - the client's NAME is printed. C&I's "Client Name" is a link (O&M's is a lookup), and the
//     cards this app raises fill only "Client" -- so without the lookup the form printed nothing,
//     or a record id;
//   - that name is read only by a role that may view clients;
//   - C&I's visits are read under C&I's field name ("Start", not "Start DateTime");
//   - the cover sheet is still O&M / RES only, and an unknown base is still refused;
//   - an O&M card is unchanged: its name comes from the lookup, with no Clients read.

'use strict';

const path = require('path');
const api = (f) => path.join(__dirname, '..', 'api', f);

let bad = 0, n = 0;
const t = (name, got, want) => {
  n++;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log((ok ? '  \x1b[32mpass\x1b[0m  ' : '  \x1b[31mFAIL\x1b[0m  ') + name
    + (ok ? '' : '\n          got  ' + JSON.stringify(got) + '\n          want ' + JSON.stringify(want)));
};

const T = require(api('_lib/tables.js'));
const R = (b, m) => T.resolve(b, m);
const CI = T.BASES.CI, OM = T.BASES.OM;

const JC_CI = 'recCIJOBCARD00001', JC_OM = 'recOMJOBCARD00001';
let DB, LISTS, CREATED, UPLOADS;
function reset() {
  LISTS = []; CREATED = []; UPLOADS = [];
  DB = {
    [CI]: {
      [R('CI', 'job_cards').tableId]: [
        // As New Job Card raises it in C&I: Client filled, Client Name (a link there) empty.
        { id: JC_CI, createdTime: '2026-12-07T10:00:00.000Z', fields: {
          'JC Reference': 'JC-2026-0143/MAINT/TE', 'Job Title': 'Harness - C&I', Client: ['recCICLIENT000001'],
          Status: 'Open', Priority: 'Normal', 'Issued Date': '2026-12-07' } },
      ],
      [R('CI', 'clients').tableId]: [
        { id: 'recCICLIENT000001', fields: { 'Client Name': 'Delmas Dairy' } },
      ],
      [R('CI', 'site_visits').tableId]: [
        { id: 'recCIVISIT0000001', fields: { 'Job Card': [JC_CI], Start: '2026-12-08T08:00:00.000Z',
          Subject: 'First visit', Status: 'Scheduled' } },
      ],
      [R('CI', 'costing').tableId]: [],
      [R('CI', 'documents').tableId]: [],
    },
    [OM]: {
      [R('OM', 'job_cards').tableId]: [
        { id: JC_OM, createdTime: '2026-12-07T10:00:00.000Z', fields: {
          'JC Reference': 'OM-2026-0217/MAINT/TE', 'Job Title': 'Harness - O&M', Client: ['recOMCLIENT000001'],
          'Client Name': ['Grootvlei'], Status: 'New' } },
      ],
      [R('OM', 'clients').tableId]: [],
      [R('OM', 'site_visits').tableId]: [
        { id: 'recOMVISIT0000001', fields: { 'Job Card': [JC_OM], 'Start DateTime': '2026-12-09T08:00:00.000Z', Subject: 'Visit' } },
      ],
      [R('OM', 'costing').tableId]: [],
      [R('OM', 'documents').tableId]: [],
    },
  };
}
const rows = (b, tb) => ((DB[b] || (DB[b] = {}))[tb] || (DB[b][tb] = []));

const stub = (file, exports) => {
  const id = require.resolve(api(file));
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('_lib/airtable.js', {
  async list(baseId, tableId) {
    LISTS.push({ baseId, tableId });
    return JSON.parse(JSON.stringify(rows(baseId, tableId)));
  },
  async fieldMaps() { return { idToName: {}, nameToId: { File: 'fldFILE0000000001' } }; },
  async findOne() { return null; },
  async create(baseId, tableId, list) {
    return list.map((fields, i) => {
      const rec = { id: 'recDOCNEW0000000' + (CREATED.length + i), fields: { ...fields } };
      rows(baseId, tableId).push(rec);
      CREATED.push({ baseId, tableId, fields });
      return rec;
    });
  },
  async update() { return {}; },
});
let WHO = null;
stub('_lib/session.js', {
  async authenticate() { return WHO; }, clientIp: () => '127.0.0.1', userAgent: () => 'verify',
  mustEnrolMfa: () => false,
});
const AUDIT = [];
stub('_lib/audit.js', { audit: (e) => AUDIT.push(e), auditNow: async (e) => { AUDIT.push(e); } });
global.fetch = async (url) => { UPLOADS.push(String(url)); return { ok: true, json: async () => ({}) }; };

const P = require(api('_lib/permissions.js'));
const F = require(api('_lib/jobcardform.js'));
// The real layout runs; this only keeps what it was given, to read the client and visits back.
let PAYLOAD = null;
const realPdf = F.jobCardFormPdf;
F.jobCardFormPdf = async (p) => { PAYLOAD = p; return realPdf(p); };
const handler = require(api('jobcard-form.js'));

const ALL = { view: true, create: true, edit: true, delete: false, export: true };
const who = (rules) => ({ ok: true, email: 'ops@tagexenergy.co.za', userRecordId: 'recUSER0000000000',
  sid: 'sid-' + Math.random(), role: {}, user: { Email: 'ops@tagexenergy.co.za' },
  perms: P.effectivePermissions(JSON.stringify(rules), null) });
const OPS = who({ job_cards: ALL, clients: { view: true }, site_visits: { view: true }, costing: { view: true },
  documents: { ...ALL, sensitivity_max: 'Confidential' } });
const NO_CLIENTS = who({ job_cards: ALL, site_visits: { view: true },
  documents: { ...ALL, sensitivity_max: 'Confidential' } });

const call = async (as, body) => {
  WHO = as; PAYLOAD = null;
  const res = { code: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; },
    send(b) { this.body = JSON.parse(b); return this; }, end() { return this; } };
  await handler({ method: 'POST', body, headers: {}, url: '/api/jobcard-form' }, res);
  return res;
};

(async () => {
  console.log('\n\x1b[1mA C&I JOB CARD PRINTS AND IS FILED\x1b[0m');
  reset();
  let r = await call(OPS, { jobCardId: JC_CI, base: 'CI', file: true });
  t('the form is built', [r.code, r.body && r.body.contentType], [200, 'application/pdf']);
  t('it is a PDF', Buffer.from((r.body && r.body.content) || '', 'base64').slice(0, 5).toString(), '%PDF-');
  t('the job card is read from C&I', LISTS.some((l) => l.baseId === CI && l.tableId === R('CI', 'job_cards').tableId), true);
  t('and nothing is read from O&M', LISTS.some((l) => l.baseId === OM), false);
  t('the client is printed by name, from the Client link', PAYLOAD && PAYLOAD.client, 'Delmas Dairy');
  t('its visit is read under C&I\'s "Start"', PAYLOAD && PAYLOAD.visits.map((v) => v.start), ['2026-12-08T08:00:00.000Z']);
  t('C&I has no tickets, so none are listed', PAYLOAD && PAYLOAD.ticketRefs, []);
  t('a copy is filed', r.body && r.body.filed && r.body.filed.ok, true);
  t('in C&I\'s Documents', CREATED.map((c) => [c.baseId, c.tableId]), [[CI, R('CI', 'documents').tableId]]);
  t('linked to the C&I job card', CREATED[0] && CREATED[0].fields['Job Card'], [JC_CI]);
  t('and the file goes to the C&I base', UPLOADS.length === 1 && UPLOADS[0].includes('/' + CI + '/'), true);
  t('the print is audited against C&I', AUDIT.some((a) => a.action === 'Export' && a.result === 'Allowed' && a.baseSymbol === 'CI'), true);

  console.log('\n\x1b[1mTHE NAME NEEDS THE RIGHT TO VIEW CLIENTS\x1b[0m');
  reset();
  r = await call(NO_CLIENTS, { jobCardId: JC_CI, base: 'CI' });
  t('the form is still built', r.code, 200);
  t('with no client name', PAYLOAD && PAYLOAD.client, '');
  t('and Clients is not read', LISTS.some((l) => l.tableId === R('CI', 'clients').tableId), false);

  console.log('\n\x1b[1mWHAT STAYS AS IT WAS\x1b[0m');
  reset();
  r = await call(OPS, { jobCardId: JC_CI, base: 'CI', cover: true });
  t('the cover sheet is refused for C&I', [r.code, r.body && r.body.reason], [400, 'bad_request']);
  r = await call(OPS, { jobCardId: JC_CI, base: 'XX' });
  t('an unknown base is refused', r.code, 400);
  r = await call(OPS, { jobCardId: JC_CI });
  t('no base named is O&M, where the C&I card is not', r.code, 404);
  reset();
  r = await call(OPS, { jobCardId: JC_OM, base: 'OM' });
  t('an O&M card prints', r.code, 200);
  t('its client from the lookup', PAYLOAD && PAYLOAD.client, 'Grootvlei');
  t('without reading Clients', LISTS.some((l) => l.tableId === R('OM', 'clients').tableId), false);
  t('its visit under "Start DateTime"', PAYLOAD && PAYLOAD.visits.map((v) => v.start), ['2026-12-09T08:00:00.000Z']);

  console.log('\n' + (bad ? '\x1b[31m\x1b[1m  ' + bad + ' FAILED\x1b[0m, ' : '  ') + (n - bad) + ' passed');
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
