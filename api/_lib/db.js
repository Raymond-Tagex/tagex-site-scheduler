// TAGEX — shared Postgres client. Copied from C:\Projects\tagex-db\lib\db.js (keep the two in step).
//
// Server-side only. Connects with the app's own role (DATABASE_URL) to Neon's POOLED host (the one with
// -pooler in its name: PgBouncer, transaction mode), so prepared statements are off and each
// serverless instance keeps a small pool. Neon requires TLS; ssl is on for any non-local host.
//
//   const db = require('./db');
//   const rows = await db.sql`select * from rma.units where internal_rma_ref = ${ref}`;
//   await db.tx(user.email, async (t) => {           // all-or-nothing; actor goes to audit.change_log
//     await t`insert into rma.signatures ${t(row)}`;
//     await t`insert into rma.events ${t(event)}`;
//   });
//
// Values come back shaped like Airtable gave them, so code moving off Airtable keeps working:
//   date -> 'YYYY-MM-DD' string, timestamptz -> ISO string, numeric/bigint -> Number, null stays null.
'use strict';

const { AsyncLocalStorage } = require('async_hooks');

// The signed-in user for the request being handled, so every change carries who made it into
// audit.change_log without passing an email through every store function. api/at.js opens the request
// and names the user once the session is checked.
const actorStore = new AsyncLocalStorage();
const withRequest = (fn) => actorStore.run({ email: '' }, fn);
const setActor = (email) => { const s = actorStore.getStore(); if (s) s.email = String(email || ''); };
const currentActor = () => (actorStore.getStore() || {}).email || '';

const OID = { int8: 20, date: 1082, timestamp: 1114, timestamptz: 1184, numeric: 1700 };

const toNumber = (x) => (x === null ? null : Number(x));
const types = {
  tagexDate:  { to: OID.date, from: [OID.date], serialize: (x) => x, parse: (x) => x },
  tagexTs:    { to: OID.timestamptz, from: [OID.timestamp, OID.timestamptz],
                serialize: (x) => (x instanceof Date ? x.toISOString() : x),
                parse: (x) => new Date(x).toISOString() },
  tagexNum:   { to: OID.numeric, from: [OID.numeric], serialize: (x) => String(x), parse: toNumber },
  tagexInt8:  { to: OID.int8, from: [OID.int8], serialize: (x) => String(x), parse: toNumber },
};

let client = null;
let options = {};

function isLocal(url) {
  return /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url);
}

/**
 * Override connection settings (tests, scripts). Call before the first query.
 * extra.role: SET LOCAL ROLE inside every transaction. Tests connect as the owner and use this to
 * run as app_delivery, so a missing grant fails a test instead of production.
 */
function configure(url, extra = {}) {
  if (client) throw new Error('db.configure() called after the first query');
  options = { url, ...extra };
}

function sql() {
  if (client) return client;
  const url = options.url || process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  client = require('postgres')(url, {   // loaded only when used: on Airtable this app needs no database
    connection: { application_name: 'tagex-om-scheduler' },
    prepare: false,                                  // required by the transaction-mode pooler
    max: Number(process.env.DB_POOL_MAX || options.max || 3),
    idle_timeout: 20,
    connect_timeout: 10,
    ssl: isLocal(url) ? false : 'require',
    transform: { undefined: null },
    types,
    onnotice: () => {},
    ...options.postgres,
  });
  return client;
}

/**
 * Run fn(t) in one transaction. `actor` (the signed-in user's email) is recorded by the audit
 * trigger for every change made inside. Throwing inside fn rolls everything back.
 */
async function tx(actor, fn) {
  return sql().begin(async (t) => {
    if (options.role) {
      if (!/^[a-z_][a-z0-9_]*$/.test(options.role)) throw new Error('db.configure: bad role name');
      await t.unsafe(`set local role ${options.role}`);
    }
    await t`select set_config('app.actor', ${String(actor == null ? currentActor() : actor)}, true)`;
    return fn(t);
  });
}

/** Run a read. Plain query normally; inside a transaction when a test role is set (see configure). */
async function read(fn) {
  return options.role ? tx(null, fn) : fn(sql());
}

async function end() {
  if (client) { const c = client; client = null; await c.end({ timeout: 5 }); }
}

module.exports = {
  get sql() { return sql(); },
  tx,
  read,
  withRequest,
  setActor,
  currentActor,
  end,
  configure,
};
