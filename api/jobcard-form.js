// POST /api/jobcard-form — the TAGEX job card, as the printed form, for one job card.
//
// THE CLIENT SENDS A RECORD ID AND NOTHING ELSE.
//
// Everything on the sheet is read here, through the same permission rules as any other request:
// the role must hold job_cards:export, and a field it may not read is stripped before the layout
// ever sees it. Building the form from a body the browser posted would be a way to print
// whatever the browser chose to claim — including the cost figures, which several roles are
// denied.
//
// Reads are fresh rather than cached: this is a document somebody signs and takes to site.
//
// { jobCardId, file: true } ALSO KEEPS A COPY in Documents, against the job card. The scheduler
// sends it once, straight after a job card is raised, so every job card has its form on the
// record without anybody having to remember to print one. Filing is a separate right
// (documents:create) checked separately -- see _lib/formfile.js -- and a refusal there still
// returns the PDF, because the person who raised the job card may print it either way.

'use strict';

const at = require('./_lib/airtable.js');
const S = require('./_lib/session.js');
const H = require('./_lib/http.js');
const A = require('./_lib/audit.js');
const T = require('./_lib/tables.js');
const P = require('./_lib/permissions.js');
const F = require('./_lib/jobcardform.js');
const FF = require('./_lib/formfile.js');
const CS = require('./_lib/coversheet.js');

const MAX_VISITS = 60;

const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
const isRecId = (v) => /^rec[A-Za-z0-9]{14}$/.test(String(v || ''));
const first = (v) => (Array.isArray(v) ? v.find((x) => typeof x === 'string' && x) || '' : (v || ''));

// The job card form prints for C&I as well as the scheduler's bases (Raymond, 7 Dec 2026), because
// New Job Card can raise a card there. C&I's Job Cards keep the core fields under O&M's names but
// not the paper form's own (inspection, approvals, acceptance...), so those print blank -- the
// same as a field this role may not read. The cover sheet and the choices stay O&M / RES.
const FORM_BASES = ['OM', 'RES', 'CI'];

/**
 * The client's name for the form. O&M's "Client Name" is a lookup holding the name; C&I's is a
 * link, as is "Client" (the one this app fills), so there the name is read from the linked
 * Clients record -- under the role's clients rule, and only if it may view clients at all:
 * filterReadFields with no rule would strip nothing.
 */
async function clientName(auth, base, f) {
  const shown = first(f['Client Name']);
  if (shown && !isRecId(shown)) return String(shown);
  const id = ids(f.Client).find(isRecId) || (isRecId(shown) ? shown : '');
  if (!id || !P.can(auth.perms, 'clients', 'view').ok) return '';
  try {
    const rows = await readAll(auth, base, 'clients');
    const c = rows.find((r) => r.id === id);
    return c ? String(c.fields['Client Name'] || '') : '';
  } catch (e) { return ''; }
}

/** One table's rows, from the scheduler's base, already stripped of whatever this role may not read. */
async function readAll(auth, base, moduleKey, sub) {
  const r = T.resolve(base, moduleKey, sub);
  if (!r.ok) throw Object.assign(new Error(r.detail), { status: r.status, reason: r.reason });
  const rule = auth.perms && auth.perms[moduleKey];
  const rows = await at.list(r.baseId, r.tableId, {});
  const { idToName } = await at.fieldMaps(r.baseId, r.tableId);
  return rows.map((rec) => ({
    id: rec.id, createdTime: rec.createdTime,
    fields: P.filterReadFields(rule, rec.fields, idToName),
  }));
}

module.exports = async function handler(req, res) {
  if (!H.methodGuard(req, res, 'POST')) return;
  if (!H.sessionModeGuard(res)) return;

  const auth = await S.authenticate(req);
  if (!auth.ok) return H.fail(res, auth.status || 401, auth.reason || 'unauthorised', auth.detail);

  const ctx = {
    ip: S.clientIp(req), userAgent: S.userAgent(req), module: 'job_cards',
    userEmail: auth.email, userRecordId: auth.userRecordId, sessionId: auth.sid,
  };

  const rl = H.sessionRateLimit(auth.sid);
  if (!rl.ok) {
    await A.auditNow({ ...ctx, action: 'View', result: 'Denied', denialReason: 'rate_limited' });
    return H.tooManyRequests(res, rl.retryAfter);
  }

  // { choices: 'Region' } asks for the options of the job card's Region select instead of a form.
  // Read from the live schema (cached up to 10 minutes), so a region added in Airtable is offered
  // on the forms without a code change. Schema only, no records: viewing job cards is enough.
  const pre = (req.body && typeof req.body === 'object') ? req.body : {};
  // { choices: 'Equipment Type' } does the same for Site Equipment's type, so a type added in
  // Airtable ("Dongle", Raymond 28 Oct 2026 -- the API cannot add a choice) is offered at once.
  const CHOICES = { Region: 'job_cards', 'Equipment Type': 'site_equipment' };
  if (pre.choices !== undefined) {
    const mod = Object.prototype.hasOwnProperty.call(CHOICES, pre.choices) ? CHOICES[pre.choices] : '';
    if (!mod) return H.fail(res, 400, 'bad_request', 'Only the Region or Equipment Type choices can be asked for.');
    const may = P.can(auth.perms, mod, 'view');
    if (!may.ok) return H.fail(res, may.status, may.reason, 'You may not view ' + mod.replace('_', ' ') + '.');
    const b = T.schedulerBase(pre.base);
    if (!b) return H.fail(res, 400, 'bad_request', 'Unknown base.');
    const r = T.resolve(b, mod);
    if (!r.ok) return H.fail(res, r.status, r.reason, r.detail);
    try {
      const schema = await at.tableSchema(r.baseId, r.tableId);
      const f = schema && schema.fields[pre.choices];
      return H.ok(res, { choices: f && f.type === 'singleSelect' ? (f.options.choices || []).map((c) => c.name) : [] });
    } catch (e) {
      return H.fail(res, 502, 'airtable_error', 'The ' + pre.choices + ' choices could not be read.');
    }
  }

  const allowed = P.can(auth.perms, 'job_cards', 'export');
  if (!allowed.ok) {
    await A.auditNow({ ...ctx, action: 'Export', result: 'Denied', denialReason: allowed.reason });
    return H.fail(res, allowed.status, allowed.reason, 'You may not print job cards.');
  }

  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const jobCardId = String(body.jobCardId || '').trim();
  if (!/^rec[A-Za-z0-9]+$/.test(jobCardId)) {
    return H.fail(res, 400, 'bad_request', 'A job card record id is required.');
  }
  const base = FORM_BASES.includes(body.base) ? body.base : T.schedulerBase(body.base);
  if (!base) return H.fail(res, 400, 'bad_request', 'Unknown base.');
  if (base === 'CI' && body.cover === true) {
    return H.fail(res, 400, 'bad_request', 'The cover sheet is for O&M and RES job cards.');
  }
  ctx.baseSymbol = base;

  try {
    const jcs = await readAll(auth, base, 'job_cards');
    const jobcard = jcs.find((r) => r.id === jobCardId);
    // Not "no such record": a job card outside this role's scope was stripped by readAll, and
    // saying which of the two it was would tell the caller a record exists.
    if (!jobcard) {
      await A.auditNow({ ...ctx, action: 'Export', result: 'Denied',
        denialReason: 'not_found_or_out_of_scope', recordId: jobCardId });
      return H.fail(res, 404, 'not_found', 'No such job card, or it is outside your access.');
    }

    const f = jobcard.fields;

    // The cover sheet's own reads start now, alongside the costing, visits and tickets below,
    // rather than after them (see ticket-report.js). gather catches its own failures.
    const coverFacts = body.cover === true ? CS.gather({ auth, base, read: (m, sub) => readAll(auth, base, m, sub),
      clientIds: ids(f.Client), contractNo: String(f['Contract Number'] || '').trim(), jobcardId: jobCardId }) : null;

    // The linked records the form prints. Each is optional: a role that may not read costs
    // still gets a job card, with that section blank rather than an error.
    let costing = {};
    try {
      const rows = await readAll(auth, base, 'costing');
      const mine = rows.filter((r) => ids(r.fields['Job Card']).includes(jobCardId));
      // The form has one Summary of Costs grid, so several costing rows are added together.
      mine.forEach((r) => {
        Object.entries(r.fields).forEach(([k, v]) => {
          if (typeof v === 'number') costing[k] = (costing[k] || 0) + v;
        });
      });
    } catch (e) { costing = {}; }

    let visits = [];
    try {
      const rows = await readAll(auth, base, 'site_visits');
      const startField = T.fieldFor('site_visits', base, 'start'); // C&I calls it "Start"
      visits = rows
        .filter((r) => ids(r.fields['Job Card']).includes(jobCardId))
        .slice(0, MAX_VISITS)
        .map((r) => ({
          start: r.fields[startField] || '',
          subject: r.fields.Subject || '',
          notes: r.fields.Notes || '',
          status: (r.fields.Status && r.fields.Status.name) || r.fields.Status || '',
        }));
    } catch (e) { visits = []; }

    let ticketRefs = [];
    try {
      const rows = await readAll(auth, base, 'tickets', 'ticket');
      ticketRefs = rows
        .filter((r) => ids(r.fields['Job Card']).includes(jobCardId))
        .map((r) => String(r.fields['Ticket Ref'] || '')).filter(Boolean);
    } catch (e) { ticketRefs = []; }

    const payload = {
      jobcard: f,
      created: jobcard.createdTime,
      client: await clientName(auth, base, f),
      site: first(f['Site / Address']),
      responsible: (f.Responsible && f.Responsible.name) || '',
      costing,
      visits,
      ticketRefs,
      bomCount: ids(f['BOM Sheets']).length,
      generatedBy: auth.email,
    };
    // { cover: true }: the O&M cover sheet (api/_lib/coversheet.js) instead of the job card form.
    // Same right (export), printed on demand and never filed: it is a summary of the record as it
    // stands, so a filed copy would be out of date the moment the job moved on.
    if (body.cover === true) {
      const facts = await coverFacts;
      const cover = await CS.coverSheetPdf({ jobcard: f, visits, ticketRefs, facts, generatedBy: auth.email });
      const ref = String(f['JC Reference'] || jobCardId);
      await A.auditNow({ ...ctx, action: 'Export', result: 'Allowed', recordId: jobCardId, newValue: 'cover sheet printed for ' + ref });
      return H.ok(res, { filename: CS.coverFilename(ref), contentType: 'application/pdf',
        content: Buffer.from(cover).toString('base64') });
    }

    const bytes = await F.jobCardFormPdf(payload);
    const filename = F.formFilename(f['JC Reference']);

    await A.auditNow({ ...ctx, action: 'Export', result: 'Allowed', recordId: jobCardId,
      newValue: 'job card form printed' });

    let filed = null;
    if (body.file === true) {
      const ref = String(f['JC Reference'] || jobCardId);
      try {
        filed = await FF.fileForm({
          auth, base, ctx, jobCardId, filename, bytes,
          name: 'Job Card form — ' + ref,
          sensitivity: F.jobCardSensitivity(payload),
          notes: 'The printed job card as it stood when it was raised, filed automatically by the '
            + 'scheduler for ' + auth.email + ' on ' + new Date().toISOString().slice(0, 10)
            + '. Print the job card again for its current state.',
        });
      } catch (e) {
        // The form was built and is returned; only the copy failed, and that is said plainly.
        filed = { ok: false, reason: 'error', detail: String(e.message || e).slice(0, 200) };
      }
    }

    return H.ok(res, {
      filename,
      contentType: 'application/pdf',
      content: Buffer.from(bytes).toString('base64'),
      filed: FF.filedSummary(filed),
    });
  } catch (e) {
    await A.auditNow({ ...ctx, action: 'Export', result: 'Denied',
      denialReason: e.reason || 'error', recordId: jobCardId });
    return H.fail(res, e.status || 500, e.reason || 'error',
      'The job card could not be built: ' + e.message);
  }
};
