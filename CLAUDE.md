# TAGEX O&M — Site Visit Scheduler, Tickets and Site Information

Site visits, job cards, tickets, site records and the documents behind them, on Airtable.
Deployed to Vercel as static files plus serverless functions. Node 24.

Shares its identity and permission model with the TAGEX Delivery Note app — same rules, same
shapes, two codebases.

## The rules that are not negotiable

Set by the business and enforced in code. Breaking one is a defect, not a style disagreement.

1. **No Airtable token in the browser, ever.** One PAT, held server-side in `AIRTABLE_PAT`.
   Every read and write goes through `POST /api/at`. A fetch straight to `api.airtable.com`
   from `public/js` is a bug, whatever it is for.
2. **Deny by default.** An unlisted module, table or field is denied. The whitelist lives in
   `api/_lib/tables.js`; permissions in `api/_lib/permissions.js`.
3. **Enforce on the server.** UI permission checks are cosmetic. The proxy re-checks regardless.
4. **The client never names a base or table id** — symbolic keys (`CI`, `OM`), resolved server-side.
5. **Passwords are hashed and never recoverable.** No plaintext in Airtable, logs or email.
6. **FICA and personal data** are Admin-only, double-gated by role *and* a per-user flag, every
   view audit-logged, never in a list view, an export or a URL. POPIA applies.
7. **Audit allowed actions as well as denied ones.**
8. **MFA is mandatory for Admin.**
9. **Generic auth errors.** No user enumeration.
10. **Nothing is ever deleted.** Cancellation is a status.

**Never write a real token into `.env.example`, documentation or app code.**

## Reading documents is guesswork, and is treated as such

`/api/siteinfo-ocr` **writes nothing**. It reads a document, reads Airtable and returns a
*proposal*; creating or updating a site still goes through `/api/at`. OCR guessing stays on a
route that cannot change anything.

Where Airtable and a scan disagree, **Airtable wins** and the disagreement is reported as a
conflict for a person to settle. A scanner misreading a SOL number must never overwrite the
real one.

**Tesseract is a print engine. Handwriting comes back wrong or empty.** Every caller treats
the output as a suggestion. The one place it acts as a control is the FICA classifier, and
there it can only ever make the classifier stricter — text it finds can block a file, never
clear one. An unreadable file reaches REVIEW, never ALLOWED.

**A scanned PDF is not one image per page.** A composited scan separates each page into a text
mask and a background, often in strips — a real 38-page agreement held 609 image objects, about
24 per page. So PDFs are rendered to page pictures in the browser (`public/js/pdfpages.js`,
pdf.js vendored under `public/vendor/`) and the server reads those. Pages are sampled as the
front of the document **plus a spread through the rest**, because a bank statement bound into
the back of a long agreement has to reach the FICA check.

## FICA pages are split out of a scan, not refused with it

Site Information → **Split a PDF** (`public/js/siteinfo-split.js`, `api/fica-docs.js`) renders every
page, asks the server for a verdict per page (FICA / other / unsure), and has a person confirm each
one. **Unsure starts as FICA**: unreadable never clears. Confirmed FICA pages are filed in **FICA
Documents** (`tbl5z9m0gfMV6QPXB`), one record per source PDF and one PDF per page. The other
pages are handed to the existing import flows, which check every file again on the server.

- **One table, in O&M only, for sites in every base** (Raymond, 22 Oct 2026). A site is named
  by Site Base + Site Record ID because Airtable cannot link across bases.
  `restricted_personal` is in `OM_ONLY` in `tables.js`, so RES never mirrors it.
- **Both flags, always.** The endpoint requires the role's and the person's Can View Restricted
  Documents flags whatever the rule's `require_user_flag` says. Anyone else is told that their
  FICA pages will not be uploaded, and they are dropped.
- **classify writes nothing and never returns the text it read.** On an ID page that text is the
  ID number. `open` returns bytes rather than Airtable's link, because that link works for anyone
  holding it for hours. `index` and `open` are both audited as Restricted Document Viewed.

## Layout

```
api/            one file per endpoint; at.js is the Airtable proxy and the
                place permissions are enforced
api/_lib/       tables.js (whitelist), permissions.js, guards.js, audit.js,
                session.js, ocr.js, pdfimages.js, jobcardform.js, tessdata/
public/js/      mod-scheduler (the big one), mod-siteinfo, siteinfo-batch,
                pdfpages, mod-admin; core.js is the shared client
public/vendor/  pdf.js, vendored (Apache-2.0)
test/           verify-*.js in node; *-harness.html in a browser
scripts/        dry-run by default, --apply to write
```

Three operating bases by symbol: **CI** (C&I), **OM** (O&M) and **RES** (residential). Several
tables exist in C&I and O&M with diverging field names — see `FIELD_ALIASES` in `tables.js`.

**RES is a structure-only duplicate of O&M** and keeps O&M's table and field ids, so `tables.js`
derives every RES mapping from O&M's (`mirrorOmToRes`). A table or field added to O&M must be
added to RES too, by hand in Airtable; `test/verify-res-mirror.js` compares the live schemas and
fails when they drift. The browser's list of bases is `TX.OPS_BASES` in `core.js`; the server's is
`OPS_BASES` in `tables.js`.

**The scheduler and tickets work in one base at a time: O&M or RES** (`SCHEDULER_BASES`; C&I has
its own scheduler). The choice is per browser (`tagex_sched_base` in localStorage) and **changing
it reloads the page**, so nothing cached from one base can be written into the other. Every call in
`mod-scheduler.js` names `SCHED_BASE`, never a literal; `/api/jobcard-form` and `/api/ticket-report`
take `base` and refuse anything but O&M or RES (none named = O&M).

**One exception: New Job Card can create in C&I** (Raymond, 7 Dec 2026; "Create in" on the form,
`omNjcSetBase`). It reads C&I's job card references and clients, writes one job card there and
nothing else; the scheduler's caches are untouched. C&I shares O&M's ids only for the core fields
(reference, title, client, type, priority, status, progress, dates), so the paper-form fields,
region, owner and contract are hidden and not sent; C&I's Status and Priority choices are its own.
Its printed form is made like an O&M card's: `/api/jobcard-form` takes `base: 'CI'` (the cover sheet
and choices do not), files it in C&I's Documents, reads C&I visits by "Start", and reads the client's
name from the linked Client record, because C&I's "Client Name" is a link, not O&M's lookup
(`test/verify-jobcard-form-ci.js`). The paper form's fields C&I has not got print blank. A job card
raised from a ticket stays in the ticket's base, because links cannot cross bases. After a save the
form is emptied for the next card (`omNjcClear`), keeping the base chosen.

## One client register: the TAGEX Clients base (`CLI`)

Every app used to keep its own clients, and the bases drifted (65 in C&I, 159 in O&M, none in
RES). Since 26 Oct 2026 (Raymond) the **TAGEX Clients** base (`app36yfax3oKYJOdI`) holds the one
register: **Clients** and **Contracts** (SUB/C&I numbers from the SxE cost log; no money).

- **Each base's Clients table stays**, because job cards, delivery notes, tickets and site
  information link to it and links cannot cross bases. Each row's **Master Client ID** names its
  register record; the register's `CI/OM/RES Client Record` fields point back.
- `scripts/provision-client-register.js` makes the tables; `scripts/load-client-register.js
  <cost-log.xlsx>` loads and stamps (dry run by default). It merges only on an exact name or a
  shared contract number; anything merely similar is reported, never merged.
- `scripts/sync-client-register.js` copies the register down. It **fills empty mirror fields
  only** and reports differences; `--overwrite` once the register is checked, `--names` once its
  names are tidy. A client whose **Use In** lists a base without a copy gets one there. Run
  `load-client-register.js` with no spreadsheet to adopt clients added straight into a base.
- **This app reads the register** through `/api/client-register` (list / ensure / create), under
  each role's `clients` rule with the proxy's own gates, field denies and record scope. The
  register is **not a module**: its ids are `T.CLIENT_REGISTER`, outside `TABLES`, so `/api/at`
  cannot resolve it and the role editor has no switch for it. A ticket or job card still links to
  this base's copy; choosing a client with no copy here makes one (`ensure`), which needs
  `clients:create` — so roles without it are offered only clients that already have a copy. A new
  client is made in the register first (`create`); a name already there is refused with that
  client named. If the register cannot be read, the lists fall back to the base's own Clients.
- **Palladium customers are in the register** (Raymond, 3 Nov 2026): `scripts/load-palladium-customers.js
  <export.xlsx>` added **Palladium Code**, **Postal / Billing Address** and **Phone**, filled the
  44 clients it matched (blanks only, names untouched) and made 287 new ones. A customer name under
  several codes (ABSA under eight site codes) is one client carrying them all. Re-runs match on
  Palladium Code. There is no Clients table in the Palladium Stock base: "the Palladium master" is
  this register.
- **The client pickers search** name, every number a client is known by (contracts, Palladium
  codes, sites' SUB / SOL numbers, numbers in the name) and its sites, addresses and contact details
  (`omCliOption`; `pick.js` `data-search` / `data-num` / `data-sub`). SUB-0148 finds SUB-148; a
  number match ranks above a name, a name above a hidden term. Site terms come only from sites the
  role may view. **"+ New client"** under the list (`data-create`, for `clients:create`) saves to the
  register at once and chooses the client; a name already there chooses that one instead.
- **Client contacts are filled where the gap is met** (Raymond, 6 Nov 2026). The Palladium export
  held 26 of ~250 subscription clients, so most have no phone, email or address. Ticket and job card
  screens show a **Client** card (`omClientCard`, inside `omConPanel`): contact person, numbers,
  email, installation address, SolaX plants; "not recorded" where empty. `clients:edit` may edit the
  four contact fields there (`/api/client-register` **update**): written to the register and this
  base's copies, each change audited old to new. The name is not editable there.
- **SolaX Plants** (register table `T.CLIENT_REGISTER.plants`), one row per plant, linked to its
  client: `scripts/load-solax-plants.js <export.csv|xlsx>` loads SolaX Cloud's plant list (dry run
  first), matching by login email, a SUB / SOL number in the plant name, the name, then location;
  anything ambiguous is loaded unlinked and reported. It fills a client's empty Email / Sites from
  the plant. Status is "at import", never live. A plant's User Name and Location are read **as the
  clients rule's Email and Sites**, so a role denied those is denied them on plants too.
- **Not yet:** the other apps (delivery, residential, RMA, C&I scheduler) and Site Information's
  client matching, which still read their own base's Clients.
- The cost log holds personal information. It is read from the .xlsx and never committed.

## Printed forms are made when the record is

Every job card and every ticket raised in the scheduler gets its printed form straight away
(`omAutoForm` in `mod-scheduler.js`): built on the server, **filed in Documents against the job
card** (`api/_lib/formfile.js`) and downloaded. A ticket raised by booking a visit is filed but not
downloaded. Reprints from the Print buttons are never filed.

- The job card form (`_lib/jobcardform.js`) reproduces *TAGEX JOB CARD TEMPLATE SEP2026.docx*; the
  ticket form (`_lib/ticketform.js`) is the same format for a ticket. Change the paper, change
  `test/verify-jobcard-form.js` first.
- Building a form is the **export** right; filing a copy is **documents:create**, checked
  separately, with the copy's Sensitivity (Confidential once it carries costs) inside the role's
  cap. Technician / Field and RMA Supervisor can raise tickets but hold neither, so their tickets
  get no form until IAM says otherwise.
- One filed copy per name ("Job Card form — REF", "Ticket form — TKT-…"); a failed upload is
  retired with Record Status = Deleted, never deleted. Document Type is "Other" because the
  select has no "Job Card" choice and the API cannot add one.
- **A ticket needs a client, not a job card** (Raymond, 26 Oct 2026). Many faults are settled
  remotely; a job card is made only when somebody must go to site, from the ticket ("Create job
  card for this ticket") or by attaching one (`omTktLinkJc`). Until then the ticket's own Client
  link names the client, its form is downloaded but not filed (`no_job_card`), and it is filed on
  attach.
- **The O&M cover sheet** (Raymond, 5 Nov 2026; *O AND M EXECUTIVE SUMMERY.docx*): "Cover sheet" on
  the ticket and job card screens; `{ cover: true }` on `/api/ticket-report` and `/api/jobcard-form`,
  drawn by `_lib/coversheet.js`. One A4 page in the template's order, filled from the record, the
  client register, its contract (warranty dates by `contract-panel.js`, so `vercel.json` ships that
  file with both functions) and the contract's Site Equipment. **Estimated cost stays blank**
  (job card money). Warranty Yes / No is a person's call: the dates are printed, nothing ticked.
  The "in file" boxes are ticked only when a link or document proves it. Printed on demand and
  **never filed** -- it is a summary of the record as it stands. Every read checks the role first.
- Both forms open with the TAGEX logo, laid out as the delivery note's head
  (`api/_lib/assets/tagex-logo.png`, copied from tagex-delivery). It is read from disk, so
  `vercel.json` ships it with `jobcard-form.js` and `ticket-report.js` via `includeFiles` — a
  new function that prints a form needs the same entry.

## Photos and files on a ticket

Raymond, 9 Dec 2026: "Add photos / files" on the ticket screen and a **Photos and files** card
(`omTktFilesCard` etc. in `mod-scheduler.js`), served by `/api/ticket-files` (list / upload / open).

- **Each file is a Documents record** linked by **Documents.Ticket** (made in O&M and RES by
  `scripts/provision-ticket-documents.js`; Airtable added the inverse "Documents" on Tickets) and to
  the ticket's job card when it has one, so it also shows with the job card's documents. His choice
  over an attachment field on Tickets: Sensitivity, Record Status and audit come with it.
- **Quotes and invoices are allowed on tickets** (his choice), filed **Confidential**. The person
  says what each file is; a quote or invoice skips the banking rules (it prints the supplier's) but
  is still refused for ID / FICA content. Every other file gets Site Information's full check.
  Unreadable means a person confirms, recorded on the record. Calling a bank statement an
  "invoice" gains only the Confidential label, under that person's name.
- Adding needs `tickets:view` + `documents:create` and the kind's sensitivity within the cap;
  reading is under the ticket's record scope and the documents cap. `open` returns bytes, never
  Airtable's link, and only for a document on that ticket. A failed upload is retired, not deleted.
- 3 MB a file (Vercel's 4.5 MB body, after base64); the browser shrinks photos to 2400 px first.
  "Quote" is not a Document Type choice yet, so quotes file as Other until somebody adds it.
- `test/verify-ticket-files.js`.

## Stock requests are raised in the delivery app

Raymond, 10 Dec 2026: an SR from a ticket or job card "with the same functionality and rules as the workflow in the
delivery application" (SR, PS, DN, add to a BOM). He chose to **open the delivery app** rather than copy its rules here.

- **"New stock request"** on the ticket and job card screens (`omStockBtn`, for `stock_requests:create`, O&M only, needs
  a job card) opens `tagex-delivery-vercel.vercel.app/?open=sr-new&base=OM&jc=rec…&ticket=TKT-…`: its New SR with the job
  card chosen and the ticket in Notes. The delivery app re-checks the role; this link grants nothing.
- **The Stock card** (`omStockCard` / `omStockLoad`) lists the job card's stock requests (BOM Sheets), picking slips (with
  the ticket's own), delivery notes and TAGEX BOMs: number, status, date, and an Open link into the delivery app.
- **This app never writes those tables.** `T.DELIVERY_OWNED` (stock_requests, tagex_bom, picking_slips, picking_slip_items,
  delivery_notes, delivery_lines, signatures): `/api/at` refuses create / update / delete before any role is consulted,
  audited as `written_in_delivery_app`. Before this, the proxy would have written slips and notes without the delivery
  app's rules. `test/verify-delivery-owned.js`.
- The delivery app has no residential base, so in RES the card says so. Change the link's shape here and in the
  delivery app's `shell.js` (`readLink`) together.

## The stock list can come from Postgres

**Everyone who may view stock sees the whole PALLADIUM list** (Raymond, 31 Dec 2026). Technician / Field has the scope "Assigned Only" and
no item is assigned to anyone, so its list was empty in both apps. `SCOPE_FIELDS.stock_items.sharedList` (STK only) lifts that scope; prices stay
hidden by `FIELD_EQUIVALENTS` ("Unit Cost" stands for all of them). A new price field on the stock master must be added there: the test names any missing.

31 Dec 2026, part of the move off Airtable. Off until `STOCK_DATA_SOURCE=postgres`; then `airtable.js` hands every call for
STK, and only STK, to `api/_lib/stock-pg.js`: same records, names, `rec` ids and errors, so at.js and the spares picker do
not know. **Read only**, in the code and in the database (role `app_scheduler`): stock is kept in the delivery app.
- `stock-formula.js`, `stock-schema.js`, `db.js` and the reading half of `stock-pg.js` are the delivery app's; keep them in step.
  A formula function it does not know is refused, never guessed at.
- **It switches on the same day as the delivery app**, never alone: they share the list.
- Tests: `test/verify-stock-pg.js` (a throw-away Postgres; `npm install --no-package-lock` first, it needs PGlite).
  `scripts/compare-stock-stores.js` compares the two stores on real data.

## Every ticket and job card shows its contract, and its equipment

Raymond, 28 Oct 2026: funder, warranty start, contract and system "will determine how the team act
on repairs, costing etc". `public/js/contract-panel.js` holds the rules; the panel opens both
detail screens and a short chip sits on both list cards.

- **The contract** is the ticket's or job card's own **Contract Number** (a ticket with none takes
  its job card's), looked up in the register's Contracts, which `/api/client-register` returns as
  `contractDetails` (Portfolio = funder, First Invoice Date, System Description). A client with
  several contracts and none chosen shows **choose**, never a guess; the register unreadable shows
  **unknown**, never "no contract".
- **Warranty from the 1st invoice date:** Solax equipment 10 years, PV panels 25, workmanship 2,
  material (breakers, isolators, DB boxes) 1. Each funder gets a monthly O&M fee; work within
  TAGEX O&M's pre-approved budget for that funder; **capital expenditure is not covered**.
- **Equipment and serial numbers** live in **Site Equipment** with the same **Contract Number**,
  not the site: job cards are rarely linked to a site (0 of 48 live ones on 28 Oct 2026). Read
  and written by field **name**, since the field is newer than RES's copy. Warranty Expiry is set
  by type: Inverter, Battery, Dongle, Monitoring 10 years; PV Module 25; anything else 1. The
  type list is read live (`/api/jobcard-form` `{ choices: 'Equipment Type' }`), so "Dongle"
  appears once it is added in Airtable.
- The Contract Number fields were created after RES was copied, so their ids are per base
  (`OM_F.JC_CONTRACT`, `TK.contract`).

## A hidden field cannot be searched on

A list or get whose `filterByFormula` or `sort` names a field the role may not read -- its `deny_read`,
or the never-return list -- is refused as `filter_on_denied_field` (`P.deniedReferences`, the same code
as the delivery app). Stripping the field from the answer is not enough: a filter on it tells the value
by halving. Whoever may edit supplier quotes is held to MFA with Admin (`mfaRole`); building a TAGEX
BOM alone is not, since project managers do that on phones with the costs hidden from them.

## Job card money is for four people

Since 20 Oct 2026 every role's `job_cards` rule denies reading and writing Budget, Actual Cost, Project
Value, Cost Exposure, Cost Variance %, Total BOM Value and PDF: Financial Summary. Only Chane, Janette,
Gus and Raymond see those figures, on the delivery app's Costing tab (`project_costing`, a key off on
the roles and on in their Permission Overrides). A scheduler screen that wants them gets them stripped,
and a filter or sort on them is refused. Do not lift the deny on a role: override denies cannot be
lifted per person, so it would open them to everyone on that role. The Costing table (labour on the
printed job card) is unchanged.

## A user may hold several Access Levels

Raymond, 2 Nov 2026: Melanie keeps Operations Manager and adds an expense role, rather than a copy
of both. Sign-in loads every linked role (one to five, `session.roleForUser`) and merges them in
`permissions.combineRoles` into one role, so everything downstream still sees a single role:

- an operation any role allows is allowed; a module no role holds stays shut;
- a field stays hidden only if **every** role that can read (or write) the module hides it — so a
  role holding `job_cards` without the money denies would open the money to its holders. Every role
  that grants `job_cards` must carry those denies;
- sensitivity caps, Default Record Scope, Approval Limit and the Can… flags take the widest;
  `scope: "own"` only if every role says so; `require_user_flag` / `audit_every_read` stay on if
  any role sets them; MFA applies if any role needs it (`mfaRole` reads the merged role);
- inactive roles are left out (all inactive is refused as before); **one role passes through
  untouched**, so nothing changes until somebody is given a second.

Admin → Users → Manage ticks the roles; `guardUserUpdate` refuses none or more than five
(`bad_roles`). The same code is copied into every TAGEX app that signs in against IAM.
**Rollout rule: nobody is given a second role until O&M, RMA, delivery, residential, work-schedule
and expenses all have this** — an app without it refuses that person outright.

## Why things are vendored

`vercel.json` sets `script-src 'self'`, so no CDN scripts. The OCR language data and pdf.js are
both committed for the same two reasons: the CSP forbids fetching them, and a page that depends
on a third party being up stops working for reasons nobody here can fix. Keep it that way.

## Testing

```bash
npm test                       # the node suites; verify-part-c needs AIRTABLE_PAT
node scripts/ui-harness.js     # then http://localhost:4321/test/<name>.html
```

`test/pdfpages-harness.html` needs a PDF served to it — pass `?pdf=<url>`. Without one it
**says SKIPPED**; a skipped section must never read as a passing one. It also needs the browser
window actually drawing: pdf.js renders nothing in a hidden or backgrounded tab.

**A test that passes for the wrong reason is worse than no test.** Put the bug back and check
the test fails.

## One trunk: `claude/delivery-status-mismatches-hq3pfj`

**This repository is worked by several Claude sessions at once**, and each branches off
whatever it last saw. That is how work gets dropped and how a decision gets quietly reversed by
somebody acting in good faith.

- **Start from `claude/delivery-status-mismatches-hq3pfj`.** It is the default branch and the
  trunk, whatever its name suggests. Fetch before you branch — it has usually moved.
- **Finish by merging back into it,** through a pull request. That is what has been happening
  here (#1, #2, #3) and it is why this repository has not lost anything; the sister repository,
  tagex-delivery, merged straight onto its trunk and did.
- **A branch that is pushed and left is a branch that is not deployed.** `vercel --prod` ships
  the local working directory, so anything only on a side branch is invisible to the next
  release.
- **Read before you rewrite.** A function carrying a comment that explains a decision had that
  decision made on purpose, and usually measured. Changing it is fine; reversing it without
  noticing is not. Say so in the commit message when you do.
- **Leave the reason in the code, not in the chat.** A convention agreed in conversation is
  invisible to the next session. This file is the one place every session reads.

## Working here

- **Verify against live Airtable before changing code.** Field names, select choices and record
  counts are knowable. The API cannot add a select choice or change a field type, but it can
  create fields.
- **`Seq` on Tickets is an autoNumber and `Ticket Ref` is a formula over it.** Ticket numbering
  cannot be rewritten; order by creation instead.
- **Say why in the comments, not what** — and keep them true. A comment claiming a fix that was
  measured not to work is worse than silence.
- `public/js/mod-scheduler.js` is large. Patch it with a script that writes to a temp file and
  renames, never in place: an encoding error mid-write once truncated it to nothing.
- Vercel refuses a request body over ~4.5 MB; base64 costs a third on top.
- Deploy with `vercel --prod`. **Ask first.**
- **The header shows the release number** (Raymond, 7 Dec 2026): `#appVersion` in `index.html`, which
  must equal `package.json`'s `version` (`test/verify-version.js`). Bump both in the change that is
  released: minor for a feature, patch for a fix.
- Confirm any schema change or new base before making it.
