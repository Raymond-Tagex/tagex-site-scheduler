// TAGEX — the stock list on Postgres (schema stock on Neon), READ ONLY.
//
// Takes the place of Airtable for ONE base, underneath airtable.js: the same calls, the same record shape,
// the same field names and record ids. Every rule in at.js -- session, rights, field denials, scope -- is above
// this and does not know which store answered.
//
// On when STOCK_DATA_SOURCE=postgres. Needs DATABASE_URL (role app_scheduler, pooled host).
//
// This app only ever lists the catalogue (loadStock in mod-scheduler.js), so nothing here writes, and app_scheduler
// could not if it did. The reading half is the delivery app's api/_lib/stock-pg.js: keep the two in step.
'use strict';

const db = require('./db.js');
const SCHEMA = require('./stock-schema.js');
const { compile } = require('./stock-formula.js');
const { AirtableError } = require('./airtable-error.js');

const BASE_ID = 'appeEsQofgu9tgngN';
const enabled = () => String(process.env.STOCK_DATA_SOURCE || '').toLowerCase() === 'postgres';
const owns = (baseId) => baseId === BASE_ID && enabled();

const fail = (status, type, message) => new AirtableError(status, { error: { type, message } });

/** A database refusal, as the error at.js already knows how to answer. The detail goes to the log only. */
function translate(e) {
  if (!e || e.name === 'AirtableError') return e;
  const code = String(e.code || '');
  console.error('[stock-pg]', code, e.message);
  if (code === '42501') return fail(403, 'NOT_AUTHORIZED', 'The database does not allow this.');
  if (/^2[23]/.test(code)) return fail(422, 'INVALID_VALUE', 'The database refused these values.');
  return fail(503, 'STORE_UNAVAILABLE', 'The stock database did not answer.');
}
const guarded = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { throw translate(e); } };

// ── the tables ─────────────────────────────────────────────────────────────
const TABLES = {};
for (const [id, t] of Object.entries(SCHEMA)) {
  const fields = Object.entries(t.fields).map(([name, [fid, type, kind, col, linked]]) => ({ name, id: fid, type, kind, col, linked }));
  TABLES[id] = { ...t, id, fields, find: new Map(fields.flatMap((f) => [[f.name, f], [f.id, f]])) };
}
function tableOf(tableId) {
  const t = TABLES[tableId];
  if (!t) throw fail(404, 'TABLE_NOT_FOUND', 'That table is not in the stock database.');
  return t;
}
function fieldOf(t, key) {
  const f = t.find.get(key);
  if (!f) throw fail(422, 'UNKNOWN_FIELD_NAME', `Unknown field name: "${String(key).slice(0, 80)}"`);
  return f;
}

const readSql = (f) => `v.${f.col}`;
const FORMULA_KIND = { text: 'text', select: 'text', barcode: 'text', lookup: 'text', num: 'num', bool: 'bool', date: 'date' };

/** One value as Airtable gives it; undefined for what Airtable leaves out (blank, unticked). */
function toAirtable(f, v) {
  if (v === null || v === undefined || v === '' || v === false) return undefined;
  if (f.kind === 'barcode') return { text: v };
  if (f.kind === 'link' || f.kind === 'lookup') return [v];
  return v;
}

function records(rows, wanted, byId) {
  return rows.map((r) => {
    const fields = {};
    wanted.forEach((f, i) => {
      const v = toAirtable(f, r[`f${i}`]);
      if (v !== undefined) fields[byId ? f.id : f.name] = v;
    });
    return { id: r.rec_id, createdTime: r.created_at, fields };
  });
}
const columns = (wanted) => ['v.rec_id', 'v.created_at', ...wanted.map((f, i) => `${readSql(f)} as f${i}`)].join(', ');

const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
/** Blanks first going up, last going down; equal rows keep their order. */
function inOrder(rows, by) {
  return [...rows].sort((x, y) => {
    for (const s of by) {
      const a = x[`s${s.n}`] ?? '';
      const b = y[`s${s.n}`] ?? '';
      const c = a === b ? 0 : a === '' ? -1 : b === '' ? 1 : s.text ? natural.compare(a, b) : a < b ? -1 : 1;
      if (c) return s.desc ? -c : c;
    }
    return 0;
  });
}

// ── reads ──────────────────────────────────────────────────────────────────
async function list(baseId, tableId, params = {}, hardCap = 5000) {
  const t = tableOf(tableId);
  const wanted = Array.isArray(params.fields) ? [...new Set(params.fields.map((n) => fieldOf(t, n)))] : t.fields;
  const args = [];
  let where = '';
  if (params.filterByFormula) {
    where = ' where ' + compile(params.filterByFormula, (key) => {
      const f = t.find.get(key);
      const kind = f && FORMULA_KIND[f.kind];
      return kind ? { kind, sql: `v.${f.col}` } : null;
    }, args);
  }
  const by = [];
  const extra = [];
  const order = (Array.isArray(params.sort) ? params.sort : []).filter((s) => s && s.field).map((s) => {
    const f = fieldOf(t, s.field);
    const kind = FORMULA_KIND[f.kind] || (f.kind === 'ts' ? 'ts' : null);
    if (!kind) throw fail(422, 'INVALID_SORT', `Records cannot be sorted on "${f.name}".`);
    const n = extra.push(`v.${f.col}`) - 1;
    by.push({ n, text: kind === 'text', desc: s.direction === 'desc' });
    return `v.${f.col} ${s.direction === 'desc' ? 'desc nulls last' : 'asc nulls first'}`;
  });
  const cap = Math.max(0, Math.min(Number(params.maxRecords) || hardCap, hardCap));
  // Text is put in order here: Airtable reads the numbers inside a name ("2-POLE" before "10-POLE"), Postgres does not.
  const here = by.some((s) => s.text);
  const text = `select ${[columns(wanted), ...extra.map((c, i) => `${c} as s${i}`)].join(', ')} from stock.${t.view} v${where}
    order by ${[...(here ? [] : order), 'v.created_at', 'v.rec_id'].join(', ')}${here ? '' : ` limit ${Math.floor(cap)}`}`;
  let rows = await db.read((q) => q.unsafe(text, args));
  if (here) rows = inOrder(rows, by).slice(0, cap);
  return records(rows, wanted, params.returnFieldsByFieldId);
}

async function get(baseId, tableId, recordId, opts = {}) {
  const t = tableOf(tableId);
  const rows = await db.read((q) => q.unsafe(`select ${columns(t.fields)} from stock.${t.view} v where v.rec_id = $1`, [String(recordId)]));
  if (!rows.length) throw fail(404, 'NOT_FOUND', 'Record not found');
  return records(rows, t.fields, opts.returnFieldsByFieldId)[0];
}

async function refuseWrite() {
  throw fail(403, 'NOT_AUTHORIZED', 'The stock list is kept in the delivery app. This app only reads it.');
}

// ── schema ─────────────────────────────────────────────────────────────────
/** As airtable.js baseSchema() gives it. The choices are the live ones (tagex.choices). */
async function baseSchema() {
  const rows = await db.read((q) => q.unsafe(`select table_name, column_name, value from tagex.choices
    where schema_name = 'stock' and active order by table_name, column_name, sort`));
  const out = {};
  for (const t of Object.values(TABLES)) {
    const fields = {};
    for (const f of t.fields) {
      const options = {};
      if (f.kind === 'select') options.choices = rows.filter((r) => r.table_name === t.table && r.column_name === f.col).map((r) => ({ name: r.value }));
      if (f.linked) options.linkedTableId = f.linked;
      fields[f.name] = { id: f.id, name: f.name, type: f.type, options };
    }
    out[t.id] = { id: t.id, name: t.name, fields, primaryFieldId: t.primary };
  }
  return out;
}

module.exports = { BASE_ID, enabled, owns, refuseWrite, list: guarded(list), get: guarded(get), baseSchema: guarded(baseSchema) };
