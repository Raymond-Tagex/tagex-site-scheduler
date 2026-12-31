// TAGEX — an Airtable formula as a Postgres condition, for the stock tables (stock-pg.js).
//
// The screens and the scope rules ask for records with Airtable formulas. Rather than rewrite each caller
// while the other bases stay on Airtable, the few functions they use are translated here.
//
// REFUSES WHAT IT DOES NOT KNOW. A search that quietly meant something else would show too much or too
// little, and a scope clause that did would be a leak. An unknown function, field or comparison is an error.
//
// Values only ever travel as parameters ($1, $2 …), and field names only as columns from stock-schema.js:
// nothing the browser sends becomes SQL text.
'use strict';

const { AirtableError } = require('./airtable-error.js');

const MAX_DEPTH = 60;
const bad = (why) => new AirtableError(422, { error: { type: 'INVALID_FILTER_BY_FORMULA', message: `The formula for filtering records is invalid: ${why}` } });

// ── reading ────────────────────────────────────────────────────────────────
function tokens(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '"' || ch === "'") {
      let s = '';
      let j = i + 1;
      for (; j < src.length && src[j] !== ch; j++) {
        if (src[j] !== '\\') { s += src[j]; continue; }
        j++;
        s += ({ n: '\n', r: '\r', t: '\t' })[src[j]] || src[j] || '';
      }
      if (j >= src.length) throw bad('a text is not closed');
      out.push({ t: 'str', v: s });
      i = j + 1;
      continue;
    }
    if (ch === '{') {
      const end = src.indexOf('}', i);
      if (end < 0) throw bad('a field name is not closed');
      out.push({ t: 'field', v: src.slice(i + 1, end).trim() });
      i = end + 1;
      continue;
    }
    const num = /^\d+(\.\d+)?/.exec(src.slice(i, i + 40));
    if (num) { out.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 200));
    if (word) { out.push({ t: 'word', v: word[0] }); i += word[0].length; continue; }
    const two = src.slice(i, i + 2);
    if (two === '!=' || two === '<=' || two === '>=') { out.push({ t: 'op', v: two }); i += 2; continue; }
    if ('=<>&(),-'.includes(ch)) { out.push({ t: 'op', v: ch }); i++; continue; }
    throw bad(`"${ch}" is not understood`);
  }
  return out;
}

/**
 * @param {string} formula
 * @param {function} fieldOf  (name or field id) => { sql, kind } or null; kind: text | num | bool | date
 * @param {Array} params      values are pushed here; the SQL refers to them by position
 * @returns {string} a boolean SQL expression, never null-valued
 */
function compile(formula, fieldOf, params) {
  const toks = tokens(String(formula));
  let p = 0;
  let depth = 0;
  const peek = (v) => toks[p] && toks[p].t === 'op' && toks[p].v === v;
  const eat = (v) => { if (!peek(v)) throw bad(`"${v}" was expected`); p++; };
  const lit = (v) => { if (v === '') return `''::text`; params.push(String(v)); return `$${params.length}::text`; };

  const text = (e) => {
    if (e.kind === 'text') return `coalesce(${e.sql}, '')`;
    if (e.kind === 'num') return `coalesce(trim_scale((${e.sql})::numeric)::text, '')`;
    if (e.kind === 'date') return `coalesce((${e.sql})::text, '')`;
    if (e.kind === 'blank') return `''`;
    throw bad('a yes/no value cannot be used as text');
  };
  const bool = (e) => {
    if (e.kind === 'bool') return `coalesce(${e.sql}, false)`;
    if (e.kind === 'text') return `(coalesce(${e.sql}, '') <> '')`;
    if (e.kind === 'num') return `(coalesce(${e.sql}, 0) <> 0)`;
    if (e.kind === 'date') return `(${e.sql} is not null)`;
    return 'false';
  };
  const B = (sql) => ({ kind: 'bool', sql });
  const isEmpty = (e) => e.kind === 'blank' || (e.kind === 'text' && e.lit === '');

  function compare(a, op, b) {
    if (op === '=' || op === '!=') {
      const not = op === '!=' ? 'not ' : '';
      if (isEmpty(a) || isEmpty(b)) {
        const e = isEmpty(a) ? b : a;
        if (isEmpty(e)) return B(op === '=' ? 'true' : 'false');
        if (e.kind === 'text') return B(`${not}(coalesce(${e.sql}, '') = '')`);
        if (e.kind === 'bool') return B(`${not}(not coalesce(${e.sql}, false))`);
        // A number that is not there and nought are the same to Airtable, both ways round (measured 31 Dec 2026).
        // Except != "", which it finds true of every number, blank ones too: refused, since nobody can mean that.
        if (e.kind === 'num' && op === '!=' && (a.lit === '' || b.lit === '')) throw bad('compare a number with BLANK(), not with ""');
        if (e.kind === 'num') return B(`${not}(coalesce(${e.sql}, 0) = 0)`);
        return B(`${not}(${e.sql} is null)`);
      }
      if (a.kind === 'text' && b.kind === 'text') return B(`${not}(${text(a)} = ${text(b)})`);
      if (a.kind === 'num' && b.kind === 'num') return B(`${not}(coalesce(${a.sql}, 0) = coalesce(${b.sql}, 0))`);
      if (a.kind === 'bool' || b.kind === 'bool') {
        const side = (e) => {
          if (e.kind === 'bool') return bool(e);
          if (e.kind === 'num' && (e.lit === 0 || e.lit === 1)) return e.lit ? 'true' : 'false';
          throw bad('a yes/no value is compared with something else');
        };
        return B(`${not}(${side(a)} = ${side(b)})`);
      }
      throw bad('two different kinds of value are compared');
    }
    if (a.kind !== 'num' || b.kind !== 'num') throw bad(`${op} compares numbers only`);
    return B(`(coalesce(${a.sql}, 0) ${op} coalesce(${b.sql}, 0))`);
  }

  const FUNCS = {
    AND: (a) => B('(' + a.map(bool).join(' and ') + ')'),
    OR: (a) => B('(' + a.map(bool).join(' or ') + ')'),
    NOT: ([a]) => B(`(not ${bool(a)})`),
    TRUE: () => B('true'),
    FALSE: () => B('false'),
    BLANK: () => ({ kind: 'blank', sql: 'null' }),
    RECORD_ID: () => ({ kind: 'text', sql: 'v.rec_id' }),
    UPPER: ([a]) => ({ kind: 'text', sql: `upper(${text(a)})` }),
    LOWER: ([a]) => ({ kind: 'text', sql: `lower(${text(a)})` }),
    TRIM: ([a]) => ({ kind: 'text', sql: `btrim(${text(a)}, E' \\t\\r\\n')` }),
    LEN: ([a]) => ({ kind: 'num', sql: `length(${text(a)})` }),
    FIND: ([needle, hay]) => ({ kind: 'num', sql: `strpos(${text(hay)}, ${text(needle)})` }),
    SUBSTITUTE: ([s, from, to]) => ({ kind: 'text', sql: `replace(${text(s)}, ${text(from)}, ${text(to)})` }),
  };
  const ARGS = { NOT: 1, TRUE: 0, FALSE: 0, BLANK: 0, RECORD_ID: 0, UPPER: 1, LOWER: 1, TRIM: 1, LEN: 1, FIND: 2, SUBSTITUTE: 3 };

  function field(name) {
    const f = fieldOf(name);
    if (!f) throw bad(`Unknown field names: ${String(name).slice(0, 80).toLowerCase()}`);
    return { kind: f.kind, sql: f.sql };
  }

  function primary() {
    const k = toks[p++];
    if (!k) throw bad('it ends too soon');
    if (k.t === 'str') return { kind: 'text', sql: lit(k.v), lit: k.v };
    if (k.t === 'num') return { kind: 'num', sql: `${lit(k.v)}::numeric`, lit: k.v };
    if (k.t === 'field') return field(k.v);
    if (k.t === 'word') {
      if (!peek('(')) return field(k.v);
      const name = k.v.toUpperCase();
      const fn = Object.prototype.hasOwnProperty.call(FUNCS, name) ? FUNCS[name] : null;
      if (!fn) throw bad(`${k.v.slice(0, 40)}() is not supported here`);
      eat('(');
      const args = [];
      if (!peek(')')) { args.push(expr()); while (peek(',')) { p++; args.push(expr()); } }
      eat(')');
      if (name in ARGS ? args.length !== ARGS[name] : !args.length) throw bad(`${name}() has the wrong number of values`);
      return fn(args);
    }
    if (k.v === '(') { const e = expr(); eat(')'); return e; }
    if (k.v === '-' && toks[p] && toks[p].t === 'num') { const n = -toks[p++].v; return { kind: 'num', sql: `${lit(n)}::numeric`, lit: n }; }
    throw bad(`"${k.v}" is out of place`);
  }
  function joined() {
    let a = primary();
    while (peek('&')) { p++; const b = primary(); a = { kind: 'text', sql: `(${text(a)} || ${text(b)})` }; }
    return a;
  }
  function expr() {
    if (++depth > MAX_DEPTH) throw bad('it is nested too deep');
    let a = joined();
    while (toks[p] && toks[p].t === 'op' && ['=', '!=', '<', '>', '<=', '>='].includes(toks[p].v)) {
      const op = toks[p++].v;
      a = compare(a, op, joined());
    }
    depth--;
    return a;
  }

  const e = expr();
  if (p !== toks.length) throw bad('there is something after its end');
  return bool(e);
}

module.exports = { compile };
