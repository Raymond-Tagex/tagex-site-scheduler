#!/usr/bin/env node
// A "Ticket" link on Documents, in O&M and RES, so photos and files can be filed against a ticket.
//
//   node scripts/provision-ticket-documents.js            # dry run
//   node scripts/provision-ticket-documents.js --apply    # creates them
//
// Raymond, 9 Dec 2026: users must be able to add photos and PDF / Word / Excel files to a ticket,
// and chose Documents + a Ticket link over an attachment field on Tickets, so ticket files keep
// Documents' Sensitivity, retire-not-delete and audit like job card and site files.
//
// Airtable makes the other side of the link on Tickets ("Documents"). RES is a structure-only copy
// of O&M (test/verify-res-mirror.js), so the field is made in both, under the same name.
//
// Additive only: a base that already has the field is left exactly as it is.

'use strict';

const { call } = require('./_airtable.js');

const APPLY = process.argv.includes('--apply');
const BASES = { OM: 'app0tq4y9wH10h6Up', RES: 'appY81aumN7ocxMNC' };
const DOCUMENTS = 'tbljdfGLoiHlrdzfs';
const TICKETS = 'tbln5V2ynpBY9sIOc';
const FIELD = 'Ticket';

(async () => {
  console.log('\n\x1b[1mTICKET LINK ON DOCUMENTS\x1b[0m' + (APPLY ? '' : '  (dry run: --apply to create)') + '\n');
  for (const [sym, base] of Object.entries(BASES)) {
    const meta = await call('GET', `meta/bases/${base}/tables`);
    const docs = (meta.tables || []).find((t) => t.id === DOCUMENTS);
    const tkts = (meta.tables || []).find((t) => t.id === TICKETS);
    if (!docs || !tkts) { console.error(`  ${sym}: REFUSED, Documents or Tickets is not in this base.`); process.exitCode = 1; continue; }
    const have = docs.fields.find((f) => f.name === FIELD);
    if (have) {
      const ok = have.type === 'multipleRecordLinks' && have.options && have.options.linkedTableId === TICKETS;
      console.log(`  ${sym}: already has "${FIELD}"` + (ok ? ' linking to Tickets. Nothing to do.' : ` but it is ${have.type}, NOT a link to Tickets. Left alone; fix it by hand.`));
      if (!ok) process.exitCode = 1;
      continue;
    }
    if (!APPLY) { console.log(`  ${sym}: would add "${FIELD}" (link to Tickets) to Documents.`); continue; }
    const made = await call('POST', `meta/bases/${base}/tables/${DOCUMENTS}/fields`, {
      name: FIELD, type: 'multipleRecordLinks',
      description: 'The ticket this photo or file was added to (scheduler, ticket screen). Raymond, 9 Dec 2026.',
      options: { linkedTableId: TICKETS },
    });
    console.log(`  ${sym}: added "${FIELD}" (${made.id}), linking to Tickets.`);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
