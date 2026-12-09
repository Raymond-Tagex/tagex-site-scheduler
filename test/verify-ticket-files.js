#!/usr/bin/env node
// /api/ticket-files: photos and PDF / Word / Excel files on a ticket (Raymond, 9 Dec 2026).
// The real handler, permission rules and file check; Airtable, the session, the audit log, OCR and
// the attachment upload are stubbed.
//
// What it pins down:
//   - a file is a Documents record linked to the ticket AND its job card, made before the bytes go;
//   - a photo is Internal; a quote or invoice is Confidential and may carry banking details, which
//     the ordinary check refuses -- but an ID document is refused under any kind;
//   - what cannot be read is refused until a person confirms it, and the confirmation is recorded;
//   - documents:create is needed to add, the sensitivity cap holds, size and type are limited;
//   - a failed upload is retired (Record Status = Deleted), never deleted;
//   - list shows only this ticket's live files within the cap; open only a file on this ticket;
//   - the ticket is read under the role's record scope; RES works, C&I (no tickets) is refused.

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
const OM = T.BASES.OM, RES = T.BASES.RES;
const TK = (b) => T.resolve(b, 'tickets', 'ticket').tableId;
const DOCS = (b) => T.resolve(b, 'documents').tableId;

const TKT = 'recTICKET00000001', TKT2 = 'recTICKET00000002', JC = 'recJOBCARD0000001';
let DB, LISTS, CREATED, UPDATES, UPLOADS, UPLOAD_OK, OCR_TEXT;
function reset() {
  LISTS = []; CREATED = []; UPDATES = []; UPLOADS = []; UPLOAD_OK = true; OCR_TEXT = '';
  const docs = [
    { id: 'recDOC00000000001', createdTime: '2026-12-08T10:00:00.000Z', fields: { 'Document Name': 'Photo', 'Document Type': 'Site Photos',
      Sensitivity: 'Internal', Ticket: [TKT], File: [{ url: 'https://dl.airtable.test/a', filename: 'roof.jpg', type: 'image/jpeg', size: 1234 }] } },
    { id: 'recDOC00000000002', createdTime: '2026-12-08T11:00:00.000Z', fields: { 'Document Name': 'Quote', 'Document Type': 'Other',
      Sensitivity: 'Confidential', Ticket: [TKT], File: [{ url: 'https://dl.airtable.test/b', filename: 'quote.pdf', type: 'application/pdf', size: 99 }] } },
    { id: 'recDOC00000000003', createdTime: '2026-12-08T12:00:00.000Z', fields: { 'Document Name': 'Failed', 'Record Status': 'Deleted',
      Sensitivity: 'Internal', Ticket: [TKT] } },
    { id: 'recDOC00000000004', createdTime: '2026-12-08T12:00:00.000Z', fields: { 'Document Name': 'Other ticket', Sensitivity: 'Internal',
      Ticket: [TKT2], File: [{ url: 'https://dl.airtable.test/d', filename: 'x.jpg', type: 'image/jpeg', size: 5 }] } },
  ];
  DB = {
    [OM]: {
      [TK('OM')]: [
        { id: TKT, fields: { 'Ticket Ref': 'TKT-2026-0128', 'Job Card': [JC],
          Documents: ['recDOC00000000001', 'recDOC00000000002', 'recDOC00000000003'] } },
        { id: TKT2, fields: { 'Ticket Ref': 'TKT-2026-0129', Documents: ['recDOC00000000004'] } },
      ],
      [DOCS('OM')]: docs,
    },
    [RES]: {
      [TK('RES')]: [{ id: TKT, fields: { 'Ticket Ref': 'TKT-RES-0001' } }],
      [DOCS('RES')]: [],
    },
  };
}
const rows = (b, tb) => ((DB[b] || (DB[b] = {}))[tb] || (DB[b][tb] = []));

// Enough of Airtable's formula language for what the handler sends: record ids, the soft-delete
// and sensitivity clauses /api/at would add, and a scope clause, which this stub treats as "not yours".
function matches(rec, formula) {
  if (!formula) return true;
  if (/FALSE\(\)/.test(formula) || /LOWER\(/.test(formula)) return false;
  const ids = [...formula.matchAll(/RECORD_ID\(\)\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
  if (ids.length && !ids.includes(rec.id)) return false;
  if (/\{Record Status\} != "Deleted"/.test(formula) && rec.fields['Record Status'] === 'Deleted') return false;
  const levels = [...formula.matchAll(/\{Sensitivity\} = "(\w+)"/g)].map((m) => m[1]);
  if (levels.length && !levels.includes(rec.fields.Sensitivity)) return false;
  return true;
}
const stub = (file, exports) => {
  const id = require.resolve(api(file));
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('_lib/airtable.js', {
  async list(baseId, tableId, params = {}) {
    LISTS.push({ baseId, tableId, formula: params.filterByFormula || '' });
    return JSON.parse(JSON.stringify(rows(baseId, tableId).filter((r) => matches(r, params.filterByFormula))));
  },
  async get(baseId, tableId, id) { return JSON.parse(JSON.stringify(rows(baseId, tableId).find((r) => r.id === id) || null)); },
  async fieldMaps() { return { idToName: {}, nameToId: { File: 'fldFILE0000000001' } }; },
  async tableSchema() {
    return { fields: { 'Document Type': { options: { choices: ['Site Photos', 'Site Report', 'Invoice', 'Other'].map((name) => ({ name })) } } } };
  },
  async create(baseId, tableId, list) {
    return list.map((fields) => {
      const rec = { id: 'recDOCNEW00000' + String(CREATED.length).padStart(3, '0'), fields: { ...fields } };
      rows(baseId, tableId).push(rec);
      CREATED.push({ baseId, tableId, fields });
      return rec;
    });
  },
  async update(baseId, tableId, id, fields) { UPDATES.push({ baseId, tableId, id, fields }); return {}; },
  async destroy() { throw new Error('nothing is ever deleted'); },
});
let WHO = null;
stub('_lib/session.js', {
  async authenticate() { return WHO; }, clientIp: () => '127.0.0.1', userAgent: () => 'verify',
  mustEnrolMfa: () => false,
});
const AUDIT = [];
stub('_lib/audit.js', { audit: (e) => AUDIT.push(e), auditNow: async (e) => { AUDIT.push(e); } });
stub('_lib/ocr.js', { async readDocument() { return { text: OCR_TEXT }; } });
global.fetch = async (url, opts) => {
  url = String(url);
  if (url.startsWith('https://content.airtable.com/')) {
    UPLOADS.push({ url, body: JSON.parse(opts.body) });
    return UPLOAD_OK ? { ok: true, json: async () => ({}) } : { ok: false, status: 422, json: async () => ({ error: { type: 'INVALID' } }) };
  }
  if (url.startsWith('https://dl.airtable.test/')) { const b = Buffer.from('BYTES:' + url); return { ok: true, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }; }
  throw new Error('unexpected fetch ' + url);
};

const P = require(api('_lib/permissions.js'));
const handler = require(api('ticket-files.js'));

const ALL = { view: true, create: true, edit: true, delete: false, export: true };
const who = (rules) => ({ ok: true, email: 'tech@tagexenergy.co.za', userRecordId: 'recUSER0000000000',
  sid: 'sid-' + Math.random(), role: {}, user: { Email: 'tech@tagexenergy.co.za' },
  perms: P.effectivePermissions(JSON.stringify(rules), null) });
const OPS = who({ tickets: ALL, documents: { ...ALL, sensitivity_max: 'Confidential' } });
const INTERNAL = who({ tickets: ALL, documents: { ...ALL, sensitivity_max: 'Internal' } });
const VIEWER = who({ tickets: ALL, documents: { view: true, sensitivity_max: 'Confidential' } });
const NO_DOCS = who({ tickets: ALL });
const OWN = who({ tickets: { ...ALL, scope: 'own' }, documents: { ...ALL, sensitivity_max: 'Confidential' } });

const call = async (as, body) => {
  WHO = as;
  const res = { code: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; },
    send(b) { this.body = JSON.parse(b); return this; }, end() { return this; } };
  await handler({ method: 'POST', body, headers: {}, url: '/api/ticket-files' }, res);
  return res;
};
const b64 = (s) => Buffer.from(s).toString('base64');
// A PDF with a readable text layer, as pdfText reads one.
const pdf = (text) => b64('%PDF-1.4\n1 0 obj\n<<>>\nstream\nBT (' + text + ') Tj ET\nendstream\nendobj\n');
const JPEG = b64('\xff\xd8\xff\xe0 a photograph of a roof');
const filler = ' Replace the 63A DC breaker on string 4, labour two hours, travel 80 km, site visit and commissioning test.';
const INVOICE = 'TAX INVOICE Invoice No 4471. Bank: FNB, Account Number 62000000000, Branch code 250655.' + filler + filler;
const IDCOPY = 'Republic of South Africa. Identity Number 8001015009087. Date of birth 1980-01-01.' + filler + filler;
const up = (extra) => ({ op: 'upload', base: 'OM', ticketId: TKT, ...extra });

(async () => {
  console.log('\n\x1b[1mA PHOTO IS ADDED TO A TICKET\x1b[0m');
  reset();
  let r = await call(OPS, up({ kind: 'photo', filename: 'roof.jpg', contentType: 'image/jpeg', content: JPEG }));
  t('it is accepted', r.code, 200);
  t('as one Documents record in O&M', CREATED.map((c) => [c.baseId, c.tableId]), [[OM, DOCS('OM')]]);
  const f = (CREATED[0] || {}).fields || {};
  t('linked to the ticket', f.Ticket, [TKT]);
  t('and to its job card', f['Job Card'], [JC]);
  t('filed Internal, as a site photo', [f.Sensitivity, f['Document Type'], f['Photo Category']], ['Internal', 'Site Photos', 'Site']);
  t('named after the ticket', f['Document Name'], 'Photo — TKT-2026-0128 — roof.jpg');
  t('the bytes go to the new record\'s File field', UPLOADS.length === 1 && UPLOADS[0].url.includes('/' + OM + '/recDOCNEW00000000/fldFILE0000000001/'), true);
  t('the addition is audited', AUDIT.some((a) => a.action === 'Create' && a.result === 'Allowed' && a.recordId === 'recDOCNEW00000000'), true);

  console.log('\n\x1b[1mQUOTES AND INVOICES ARE ALLOWED, AND CONFIDENTIAL\x1b[0m');
  reset();
  r = await call(OPS, up({ kind: 'invoice', filename: 'supplier.pdf', contentType: 'application/pdf', content: pdf(INVOICE) }));
  t('an invoice with banking details is accepted as an invoice', r.code, 200);
  t('filed Confidential, as an Invoice, with no photo category',
    [CREATED[0] && CREATED[0].fields.Sensitivity, CREATED[0] && CREATED[0].fields['Document Type'], CREATED[0] && CREATED[0].fields['Photo Category']],
    ['Confidential', 'Invoice', undefined]);
  reset();
  r = await call(OPS, up({ kind: 'quote', filename: 'supplier-quote.pdf', contentType: 'application/pdf', content: pdf(INVOICE) }));
  t('a quote likewise; "Quote" is not a choice yet, so Other', [r.code, CREATED[0] && CREATED[0].fields['Document Type'], CREATED[0] && CREATED[0].fields.Sensitivity], [200, 'Other', 'Confidential']);
  reset();
  r = await call(OPS, up({ kind: 'other', filename: 'supplier.pdf', contentType: 'application/pdf', content: pdf(INVOICE) }));
  t('the same invoice as an ordinary file is refused', [r.code, r.body.reason], [422, 'sensitive_content']);
  t('and nothing is created', CREATED.length, 0);
  t('the refusal names the file, never its contents', AUDIT.some((a) => a.denialReason === 'sensitive_content' && a.newValue === 'supplier.pdf'), true);
  reset();
  r = await call(OPS, up({ kind: 'invoice', filename: 'scan.pdf', contentType: 'application/pdf', content: pdf(IDCOPY) }));
  t('an ID document called an invoice is still refused', [r.code, r.body.reason, CREATED.length], [422, 'sensitive_content', 0]);
  reset();
  r = await call(OPS, up({ kind: 'invoice', filename: 'ID copy.jpg', contentType: 'image/jpeg', content: JPEG }));
  t('so is one named as an ID copy', r.code, 422);
  reset(); OCR_TEXT = 'Identity Number 8001015009087';
  r = await call(OPS, up({ kind: 'invoice', filename: 'photo-of-invoice.jpg', contentType: 'image/jpeg', content: JPEG, confirmedOperational: true }));
  t('and one whose photo reads as an ID, even when confirmed', [r.code, CREATED.length], [422, 0]);

  console.log('\n\x1b[1mWHAT CANNOT BE READ NEEDS A PERSON\x1b[0m');
  reset();
  r = await call(OPS, up({ kind: 'other', filename: 'scan.pdf', contentType: 'application/pdf', content: b64('%PDF-1.4 no text') }));
  t('an unreadable scan asks for confirmation', [r.code, r.body.reason, CREATED.length], [422, 'review_required', 0]);
  r = await call(OPS, up({ kind: 'other', filename: 'scan.pdf', contentType: 'application/pdf', content: b64('%PDF-1.4 no text'), confirmedOperational: true }));
  t('confirmed, it is added', r.code, 200);
  t('and the confirmation is on the record', /Confirmed by tech@tagexenergy\.co\.za as operational/.test(CREATED[0] && CREATED[0].fields.Notes), true);
  reset();
  r = await call(OPS, up({ kind: 'invoice', filename: 'scan.jpg', contentType: 'image/jpeg', content: JPEG }));
  t('an unreadable invoice photo asks too', [r.code, r.body.reason], [422, 'review_required']);

  console.log('\n\x1b[1mWHO MAY, AND WHAT\x1b[0m');
  reset();
  r = await call(NO_DOCS, up({ kind: 'photo', filename: 'a.jpg', contentType: 'image/jpeg', content: JPEG }));
  t('no documents right, no upload', [r.code >= 400 && r.code < 500, CREATED.length], [true, 0]);
  t('and the refusal is audited', AUDIT.some((a) => a.result === 'Denied' && a.recordId === TKT), true);
  r = await call(VIEWER, up({ kind: 'photo', filename: 'a.jpg', contentType: 'image/jpeg', content: JPEG }));
  t('viewing documents is not adding them', [r.code >= 400, CREATED.length], [true, 0]);
  r = await call(INTERNAL, up({ kind: 'invoice', filename: 'supplier.pdf', contentType: 'application/pdf', content: pdf(INVOICE) }));
  t('a role capped at Internal cannot add a Confidential invoice', [r.code, r.body.reason, CREATED.length], [403, 'sensitivity', 0]);
  r = await call(OPS, up({ kind: 'photo', filename: 'a.exe', contentType: 'application/x-msdownload', content: JPEG }));
  t('a program is refused', r.code, 415);
  r = await call(OPS, up({ kind: 'photo', filename: 'big.jpg', contentType: 'image/jpeg', content: Buffer.alloc(3 * 1024 * 1024 + 1).toString('base64') }));
  t('over 3 MB is refused', r.code, 413);
  r = await call(OPS, up({ kind: 'selfie', filename: 'a.jpg', contentType: 'image/jpeg', content: JPEG }));
  t('an unknown kind is refused', r.code, 400);
  r = await call(OPS, { op: 'upload', base: 'CI', ticketId: TKT, kind: 'photo', filename: 'a.jpg', contentType: 'image/jpeg', content: JPEG });
  t('C&I has no tickets', r.code, 400);
  t('nothing was created along the way', CREATED.length, 0);

  console.log('\n\x1b[1mA FAILED UPLOAD IS RETIRED, NOT DELETED\x1b[0m');
  reset(); UPLOAD_OK = false;
  r = await call(OPS, up({ kind: 'photo', filename: 'roof.jpg', contentType: 'image/jpeg', content: JPEG }));
  t('the user is told', [r.code, r.body.reason], [502, 'upload_failed']);
  t('the empty record is marked Deleted', UPDATES.map((u) => [u.id, u.fields['Record Status']]), [['recDOCNEW00000000', 'Deleted']]);

  console.log('\n\x1b[1mLISTING AND OPENING\x1b[0m');
  reset();
  r = await call(OPS, { op: 'list', base: 'OM', ticketId: TKT });
  t('lists this ticket\'s live files, newest first', r.body.files && r.body.files.map((x) => x.id), ['recDOC00000000002', 'recDOC00000000001']);
  t('with name, size and type, and no Airtable link', r.body.files && r.body.files[1],
    { id: 'recDOC00000000001', name: 'Photo', type: 'Site Photos', sensitivity: 'Internal', notes: '',
      created: '2026-12-08T10:00:00.000Z', filename: 'roof.jpg', size: 1234, contentType: 'image/jpeg' });
  r = await call(INTERNAL, { op: 'list', base: 'OM', ticketId: TKT });
  t('a role capped at Internal does not see the Confidential quote', r.body.files && r.body.files.map((x) => x.id), ['recDOC00000000001']);
  r = await call(NO_DOCS, { op: 'list', base: 'OM', ticketId: TKT });
  t('no documents right, no list', r.code >= 400, true);
  r = await call(OPS, { op: 'open', base: 'OM', ticketId: TKT, documentId: 'recDOC00000000001' });
  t('a file on the ticket opens, as bytes', [r.code, r.body.filename, Buffer.from(r.body.content || '', 'base64').toString()],
    [200, 'roof.jpg', 'BYTES:https://dl.airtable.test/a']);
  t('and the view is audited', AUDIT.some((a) => a.action === 'View' && a.result === 'Allowed' && a.recordId === 'recDOC00000000001'), true);
  r = await call(OPS, { op: 'open', base: 'OM', ticketId: TKT, documentId: 'recDOC00000000004' });
  t('another ticket\'s file cannot be opened through this one', r.code, 404);
  r = await call(INTERNAL, { op: 'open', base: 'OM', ticketId: TKT, documentId: 'recDOC00000000002' });
  t('nor a file above the role\'s cap', r.code, 404);

  console.log('\n\x1b[1mRECORD SCOPE, AND RES\x1b[0m');
  reset();
  r = await call(OWN, { op: 'list', base: 'OM', ticketId: TKT });
  t('a role scoped to its own tickets is not shown another\'s', r.code, 404);
  t('because the ticket is read under that scope', LISTS.some((l) => l.tableId === TK('OM') && /FALSE\(\)|LOWER\(/.test(l.formula)), true);
  reset();
  r = await call(OPS, { op: 'upload', base: 'RES', ticketId: TKT, kind: 'photo', filename: 'a.jpg', contentType: 'image/jpeg', content: JPEG });
  t('a RES ticket\'s file goes to RES', [r.code, CREATED.map((c) => c.baseId)], [200, [RES]]);
  t('with no job card link when the ticket has none', CREATED[0] && CREATED[0].fields['Job Card'], undefined);

  console.log('\n' + (bad ? '\x1b[31m\x1b[1m  ' + bad + ' FAILED\x1b[0m, ' : '  ') + (n - bad) + ' passed');
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
