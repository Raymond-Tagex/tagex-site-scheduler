// POST /api/ticket-files — photos and PDF / Word / Excel files on a ticket.
//
//   { op:'list',   base, ticketId }                                   -> { files:[…] }
//   { op:'upload', base, ticketId, kind, filename, contentType, content, confirmedOperational? }
//                                                                      -> { file }
//   { op:'open',   base, ticketId, documentId }                        -> { filename, contentType, content }
//
// Raymond, 9 Dec 2026: users add photos and files to a ticket. Each file is a Documents record
// linked to the ticket by Documents.Ticket (scripts/provision-ticket-documents.js), and to the
// ticket's job card too when it has one, so it also shows among the job card's documents. Kept in
// Documents rather than an attachment field on Tickets so it has Sensitivity, Record Status
// (retired, never deleted) and an audit trail like every other file (his choice, same day).
//
// THE FILE CHECK. Quotes and invoices are allowed on a ticket (his choice) and filed Confidential;
// anything else goes through exactly the Site Information check (siteinfo-upload.js classifyDeep),
// which refuses financial and FICA content and asks a person to confirm what it cannot read. The
// person says which a file is (kind). A quote or invoice prints the supplier's banking details, so
// the bank-detail rules cannot apply to it; it is checked for identity and FICA material instead
// (FICA_NAME / FICA_TEXT), and what cannot be read must be confirmed to hold none. Calling a bank
// statement an "invoice" therefore buys only the Confidential label and a narrower check, and it
// is recorded against the person who said so.
//
// open returns bytes rather than Airtable's link, because that link works for anyone holding it.

'use strict';

const T = require('./_lib/tables.js');
const P = require('./_lib/permissions.js');
const at = require('./_lib/airtable.js');
const S = require('./_lib/session.js');
const H = require('./_lib/http.js');
const A = require('./_lib/audit.js');
const SU = require('./siteinfo-upload.js');

// Vercel refuses a request over ~4.5 MB and base64 adds a third, so ~3 MB of file is the most a
// request can carry. The browser shrinks photos to fit before sending.
const MAX_BYTES = 3 * 1024 * 1024;
const FICA_SCAN_PAGES = 6;

const KINDS = {
  photo:   { label: 'Photo',   sensitivity: 'Internal' },
  report:  { label: 'Report',  sensitivity: 'Internal' },
  quote:   { label: 'Quote',   sensitivity: 'Confidential', financial: true },
  invoice: { label: 'Invoice', sensitivity: 'Confidential', financial: true },
  other:   { label: 'File',    sensitivity: 'Internal' },
};

const TYPES = /^(image\/|application\/pdf$|application\/msword$|application\/vnd\.ms-excel$|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml|spreadsheetml)\.)/i;
const EXTS = /\.(jpe?g|png|gif|webp|heic|heif|bmp|tiff?|pdf|docx?|xlsx?)$/i;

// Identity and FICA material, which a quote or invoice must not carry. The bank-detail rules of
// the full check are left out on purpose: every invoice prints the supplier's account details.
const FICA_NAME = /(fica|kyc|\bid[\s_-]?(doc|copy|document|number)|identity|passport|licence|license|driver'?s?[\s_-]?lic|proof[\s_-]?of[\s_-]?(res|address)|payslip|salary|bank[\s_-]?statement)/i;
const FICA_TEXT = [
  /identity\s+(number|document)/i,
  /\bid\s*(?:no|number)\b[^0-9]{0,24}\d{6,}/i,
  /passport\s*(?:no|number)\b[^0-9]{0,24}\d{5,}/i,
  /driver'?s?\s+licence/i, /date\s+of\s+birth/i,
  /bank\s+statement/i, /proof\s+of\s+(residence|address)/i,
];
const ficaText = (text) => FICA_TEXT.some((re) => re.test(text));

const isImg = (ct, fn) => /^image\//i.test(ct) || /\.(jpe?g|png|gif|webp|heic|heif|bmp|tiff?)$/i.test(fn);
const isPdf = (ct, fn) => /pdf/i.test(ct) || /\.pdf$/i.test(fn);

/**
 * A quote or invoice: refused if it shows identity or FICA material; REVIEW (a person confirms)
 * when nothing could be read; ALLOWED when its text was read and showed none. OCR only tightens.
 */
async function financialVerdict({ filename, contentType, buf }) {
  if (FICA_NAME.test(filename)) return { verdict: 'BLOCKED', reason: 'The file name indicates identity or FICA content.' };
  let text = '';
  if (isPdf(contentType, filename)) {
    try { text = SU.pdfText(buf); } catch (e) { text = ''; }
  } else if (!isImg(contentType, filename)) {
    try { text = require('./_lib/officetext.js').officeText(buf, filename, contentType).text || ''; } catch (e) { text = ''; }
  }
  if (ficaText(text)) return { verdict: 'BLOCKED', reason: 'The document text indicates identity or FICA content.' };
  if (text.trim().length > 200) return { verdict: 'ALLOWED', reason: 'Quote or invoice' };
  if (isImg(contentType, filename) || isPdf(contentType, filename)) {
    try {
      const read = await require('./_lib/ocr.js').readDocument(buf, filename, contentType, FICA_SCAN_PAGES, true);
      if (ficaText(read.text || '')) return { verdict: 'BLOCKED', reason: 'Reading the scan showed identity or FICA content.' };
    } catch (e) { /* OCR is an extra pass: a failure leaves REVIEW */ }
  }
  return { verdict: 'REVIEW', reason: 'The contents could not be read, so this file cannot be cleared automatically.' };
}

const linkIds = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : x && x.id)).filter(Boolean) : []);
const sel = (v) => (v && typeof v === 'object' ? v.name : v) || '';

module.exports = async function handler(req, res) {
  if (!H.methodGuard(req, res, 'POST')) return;
  if (!H.sessionModeGuard(res)) return;

  const auth = await S.authenticate(req);
  if (!auth.ok) return H.fail(res, auth.status || 401, auth.reason || 'unauthorised', auth.detail);

  let body;
  try { body = await H.readBody(req); }
  catch (e) { return H.fail(res, 400, e.code || 'bad_request', e.message); }

  const op = String(body.op || '');
  if (!['list', 'upload', 'open'].includes(op)) return H.fail(res, 400, 'bad_request', 'op must be list, upload or open.');
  const base = T.schedulerBase(body.base);
  if (!base) return H.fail(res, 400, 'bad_request', 'Unknown base.');
  const ticketId = String(body.ticketId || '');
  if (!/^rec[A-Za-z0-9]{14}$/.test(ticketId)) return H.fail(res, 400, 'bad_request', 'A ticket record id is required.');

  const ctx = { ip: S.clientIp(req), userAgent: S.userAgent(req), module: 'documents', baseSymbol: base,
    userEmail: auth.email, userRecordId: auth.userRecordId, sessionId: auth.sid };
  const action = op === 'upload' ? 'Create' : 'View';

  const rl = H.sessionRateLimit(auth.sid);
  if (!rl.ok) {
    await A.auditNow({ ...ctx, action, result: 'Denied', denialReason: 'rate_limited' });
    return H.tooManyRequests(res, rl.retryAfter);
  }

  // The ticket must be one this role may see; the file is a document, under the documents rule.
  const need = [['tickets', 'view'], ['documents', op === 'upload' ? 'create' : 'view']];
  let docRule = null, tkRule = null;
  for (const [mod, o] of need) {
    const ok = P.can(auth.perms, mod, o);
    if (!ok.ok) {
      await A.auditNow({ ...ctx, action, result: 'Denied', denialReason: ok.reason, recordId: ticketId });
      return H.fail(res, ok.status, ok.reason, op === 'upload' ? 'You may not add files to tickets.' : 'You may not view ticket files.');
    }
    if (mod === 'documents') docRule = ok.rule; else tkRule = ok.rule;
  }

  const tk = T.resolve(base, 'tickets', 'ticket');
  const docs = T.resolve(base, 'documents');
  if (!tk.ok) return H.fail(res, tk.status, tk.reason, tk.detail);
  if (!docs.ok) return H.fail(res, docs.status, docs.reason, docs.detail);

  try {
    // Read under the role's record scope, as /api/at does: a ticket outside it looks like none.
    const scoped = (mod, rule, f) => P.buildReadFilter({ moduleKey: mod, baseSymbol: base, rule,
      scope: P.effectiveScope(auth.role, auth.user, rule), user: auth.user, clientFilter: f });
    const tkFilter = scoped('tickets', tkRule, `RECORD_ID()=${P.lit(ticketId)}`);
    const ticket = tkFilter === 'FALSE()' ? null
      : (await at.list(tk.baseId, tk.tableId, { filterByFormula: tkFilter, maxRecords: 1 }))[0];
    if (!ticket) {
      await A.auditNow({ ...ctx, action, result: 'Denied', denialReason: 'scope_excluded', recordId: ticketId });
      return H.fail(res, 404, 'not_found', 'No such ticket, or it is outside your access.');
    }
    const ref = String(ticket.fields['Ticket Ref'] || ticketId);
    const docIds = linkIds(ticket.fields.Documents);
    const cap = docRule && docRule.sensitivity_max;
    const { idToName } = await at.fieldMaps(docs.baseId, docs.tableId);
    // A document this role may see: not retired, within its sensitivity cap, fields it may read.
    const visible = (r) => sel(r.fields['Record Status']) !== 'Deleted'
      && T.sensitivityAllowed(sel(r.fields.Sensitivity) || 'Restricted', cap);

    if (op === 'list') {
      let rows = [];
      if (docIds.length) {
        const formula = scoped('documents', docRule,
          'OR(' + docIds.slice(0, 200).map((id) => `RECORD_ID()=${P.lit(id)}`).join(',') + ')');
        if (formula !== 'FALSE()') rows = await at.list(docs.baseId, docs.tableId, { filterByFormula: formula });
      }
      const files = rows.filter(visible).map((r) => {
        const f = P.filterReadFields(docRule, r.fields, idToName);
        const att = (Array.isArray(f.File) && f.File[0]) || null;
        return {
          id: r.id, name: String(f['Document Name'] || ''), type: sel(f['Document Type']),
          sensitivity: sel(f.Sensitivity), notes: String(f.Notes || ''), created: r.createdTime || f.Date || '',
          filename: att ? att.filename : '', size: att ? att.size : 0, contentType: att ? att.type : '',
        };
      }).sort((a, b) => String(b.created).localeCompare(String(a.created)));
      return H.ok(res, { files, hidden: rows.length - files.length });
    }

    if (op === 'open') {
      const documentId = String(body.documentId || '');
      // Only a document filed on THIS ticket, so a ticket id cannot be used to reach any other.
      if (!docIds.includes(documentId)) return H.fail(res, 404, 'not_found', 'That file is not on this ticket.');
      const dFilter = scoped('documents', docRule, `RECORD_ID()=${P.lit(documentId)}`);
      const d = dFilter === 'FALSE()' ? null
        : (await at.list(docs.baseId, docs.tableId, { filterByFormula: dFilter, maxRecords: 1 }))[0];
      if (!d || !visible(d)) {
        await A.auditNow({ ...ctx, action, result: 'Denied', denialReason: 'not_found_or_above_cap', recordId: documentId });
        return H.fail(res, 404, 'not_found', 'That file is not on this ticket, or it is outside your access.');
      }
      const f = P.filterReadFields(docRule, d.fields, idToName);
      const att = Array.isArray(f.File) && f.File[0];
      if (!att || !att.url) return H.fail(res, 404, 'not_found', 'That document holds no file.');
      const got = await fetch(att.url);
      if (!got.ok) return H.fail(res, 502, 'airtable_error', 'The file could not be fetched from Airtable.');
      const bytes = Buffer.from(await got.arrayBuffer());
      await A.auditNow({ ...ctx, action, result: 'Allowed', recordId: documentId, newValue: att.filename + ' (ticket ' + ref + ')' });
      return H.ok(res, { filename: att.filename, contentType: att.type || 'application/octet-stream', content: bytes.toString('base64') });
    }

    // ── upload ──────────────────────────────────────────────────────────────
    const kind = Object.prototype.hasOwnProperty.call(KINDS, body.kind) ? body.kind : '';
    if (!kind) return H.fail(res, 400, 'bad_request', 'Say what the file is: photo, report, quote, invoice or other.');
    const K = KINDS[kind];
    const filename = String(body.filename || '').replace(/[\\/]/g, '_').slice(0, 200);
    const contentType = String(body.contentType || 'application/octet-stream').slice(0, 120);
    if (!filename || !body.content) return H.fail(res, 400, 'bad_request', 'A file name and the file are required.');
    if (!TYPES.test(contentType) && !EXTS.test(filename)) {
      return H.fail(res, 415, 'unsupported_type', 'Only photos, PDF, Word and Excel files can be added to a ticket.');
    }
    const buf = Buffer.from(String(body.content), 'base64');
    if (!buf.length) return H.fail(res, 400, 'bad_request', 'The file is empty.');
    if (buf.length > MAX_BYTES) {
      return H.fail(res, 413, 'file_too_large', `That file is ${(buf.length / 1048576).toFixed(1)} MB. The limit is 3 MB.`);
    }
    if (!T.sensitivityAllowed(K.sensitivity, cap)) {
      await A.auditNow({ ...ctx, action, result: 'Denied', denialReason: 'sensitivity', recordId: ticketId, field: 'File', newValue: filename });
      return H.fail(res, 403, 'sensitivity', `A ${K.label.toLowerCase()} is filed ${K.sensitivity}, above what your role may add.`);
    }

    const verdict = K.financial
      ? await financialVerdict({ filename, contentType, buf })
      : await SU.classifyDeep({ filename, contentType, buf });
    if (verdict.verdict === 'BLOCKED') {
      // The name only, never the contents: this material must not enter the logs either.
      await A.auditNow({ ...ctx, action, result: 'Denied', denialReason: 'sensitive_content', recordId: ticketId, field: 'File', newValue: filename });
      return H.fail(res, 422, 'sensitive_content', verdict.reason + ' It was not added.'
        + (K.financial ? '' : ' If it is a supplier quote or invoice, add it as one.'), { verdict: 'BLOCKED' });
    }
    if (verdict.verdict === 'REVIEW' && body.confirmedOperational !== true) {
      await A.auditNow({ ...ctx, action, result: 'Denied', denialReason: 'unclassified_content', recordId: ticketId, field: 'File', newValue: filename });
      return H.fail(res, 422, 'review_required', verdict.reason + (K.financial
        ? ' Confirm it holds no ID, passport or other personal documents.'
        : ' Confirm it holds only operational information.'), { verdict: 'REVIEW' });
    }

    // Document Type is a fixed select the API cannot add to: "Quote" is used once it exists.
    const schema = await at.tableSchema(docs.baseId, docs.tableId);
    const choices = new Set(((((schema.fields['Document Type'] || {}).options) || {}).choices || []).map((c) => c.name));
    const img = isImg(contentType, filename);
    const docType = kind === 'invoice' ? 'Invoice'
      : kind === 'quote' ? (choices.has('Quote') ? 'Quote' : 'Other')
        : kind === 'report' ? 'Site Report'
          : img ? 'Site Photos' : 'Other';
    const jobCards = linkIds(ticket.fields['Job Card']);
    const notes = [
      'Ticket ' + ref, K.label, 'Added by ' + auth.email,
      verdict.verdict === 'REVIEW' ? 'Confirmed by ' + auth.email + (K.financial ? ' to hold no personal documents' : ' as operational') : '',
    ].filter(Boolean).join(' — ').slice(0, 500);

    const created = await at.create(docs.baseId, docs.tableId, [{
      'Document Name': (K.label + ' — ' + ref + ' — ' + filename).slice(0, 200),
      'Document Type': choices.has(docType) ? docType : 'Other',
      ...(img && !K.financial ? { 'Photo Category': 'Site' } : {}),
      // Linked at creation: a second write can fail on its own, and an unlinked file is lost.
      Ticket: [ticketId],
      ...(jobCards.length ? { 'Job Card': jobCards } : {}),
      Notes: notes,
      Sensitivity: K.sensitivity,
    }]);
    const doc = (Array.isArray(created) ? created : (created.records || []))[0];
    if (!doc) throw new Error('The document record could not be created.');

    const { nameToId } = await at.fieldMaps(docs.baseId, docs.tableId);
    let upErr = '';
    if (!nameToId.File) upErr = 'The Documents table has no File field.';
    else {
      const up = await fetch(`https://content.airtable.com/v0/${docs.baseId}/${doc.id}/${nameToId.File}/uploadAttachment`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + process.env.AIRTABLE_PAT, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentType, filename, file: String(body.content) }),
      });
      if (!up.ok) {
        const d = await up.json().catch(() => ({}));
        upErr = 'Airtable refused the file: ' + String((d.error && (d.error.message || d.error.type)) || up.status);
      }
    }
    if (upErr) {
      // Retired, never deleted (rule 10): the empty record stays, marked, out of every list.
      await at.update(docs.baseId, docs.tableId, doc.id, { 'Record Status': 'Deleted',
        Notes: (notes + ' — upload failed: ' + upErr).slice(0, 500) }).catch(() => {});
      await A.auditNow({ ...ctx, action, result: 'Denied', denialReason: 'upload_failed', recordId: doc.id, field: 'File', newValue: filename });
      return H.fail(res, 502, 'upload_failed', upErr);
    }

    await A.auditNow({ ...ctx, action, result: 'Allowed', recordId: doc.id, field: 'File',
      newValue: filename + ' → ticket ' + ref + ' (' + K.label + ', ' + K.sensitivity + ', ' + verdict.verdict + ')' });
    return H.ok(res, { file: { id: doc.id, name: (K.label + ' — ' + ref + ' — ' + filename).slice(0, 200),
      type: docType, sensitivity: K.sensitivity, filename, size: buf.length, contentType } });
  } catch (e) {
    await A.auditNow({ ...ctx, action, result: 'Denied', denialReason: 'error', recordId: ticketId });
    return H.fail(res, 500, 'error', String(e.message || e).slice(0, 300));
  }
};

module.exports.financialVerdict = financialVerdict;
module.exports.KINDS = KINDS;
module.exports.MAX_BYTES = MAX_BYTES;
