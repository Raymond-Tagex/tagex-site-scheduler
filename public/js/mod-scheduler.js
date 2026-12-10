// TAGEX — O&M Site Visit Scheduler + Tickets, ported into the operations platform.
//
// Was a standalone page (tagex-merged-om-scheduler/index.html, 1,916 lines) in which every
// user pasted an Airtable Personal Access Token, kept in localStorage as `tagex_pat`, and
// identified themselves through a JavaScript prompt() stored as `tagex_user`.
//
// WHAT CHANGED
//   - The PAT is gone. All seven Airtable calls go through TX.api -> /api/at.
//   - Identity is the signed-in session, not a typed-in name.
//   - The token gate is gone; the platform's login screen covers this module.
//   - Inline on*= handlers are gone, so the Content-Security-Policy can stay strict.
//   - Its CSS is scoped to .mod-scheduler (public/css/scheduler.css) so the two apps
//     cannot restyle one another.
//
// WHAT DID NOT CHANGE
//   The calendar, dashboard, tickets and all their behaviour. Beyond the API shim at the
//   top and the wiring at the bottom, this is the original logic.

/* eslint-disable */
(function () {
  'use strict';

  let booted = false;

// ── API SHIM — replaces the six functions that used to hold a PAT ────────────
//
// Same names, same signatures, same return shapes, so the 1,300 lines below are unchanged.
// Only the transport moved: every call now goes through TX.api -> /api/at, which enforces
// the permission matrix server-side.
//
// The app addresses Airtable fields by ID (returnFieldsByFieldId), which the proxy supports —
// it resolves ids against the live schema before applying field rules, so a denied field is
// stripped whichever way the record is keyed.

// ── which base ─────────────────────────────────────────────────────────────────
// The scheduler works in ONE base at a time: O&M, or RES (its structure-only duplicate, with the
// same table and field ids, so everything below works unchanged). C&I has its own scheduler.
//
// Fixed for the life of the page. Changing it stores the choice and RELOADS: visits, people, job
// cards, tickets and spares are cached all through this file, and a reload is the one way to be
// sure a record id read in one base is never written into the other. The server re-checks the
// base on every request regardless (tables.js SCHEDULER_BASES).
const SCHED_BASE_KEY = 'tagex_sched_base';
const SCHED_BASES = TX.OPS_BASES.filter((b) => b.key === 'OM' || b.key === 'RES');
const SCHED_BASE = (() => {
  try {
    const v = localStorage.getItem(SCHED_BASE_KEY);
    if (SCHED_BASES.some((b) => b.key === v)) return v;
  } catch (e) { /* storage blocked: the default is fine */ }
  return 'OM';
})();
const SCHED_LABEL = TX.baseLabel(SCHED_BASE);

function wireBasePicker() {
  const sel = document.getElementById('schedBase');
  if (sel) {
    sel.innerHTML = SCHED_BASES.map((b) => '<option value="' + b.key + '"'
      + (b.key === SCHED_BASE ? ' selected' : '') + '>' + TX.esc(b.label) + '</option>').join('');
    sel.addEventListener('change', () => {
      try { localStorage.setItem(SCHED_BASE_KEY, sel.value); } catch (e) { /* see below */ }
      // Storage blocked means the reload would come back on the old base; say so, don't loop.
      let stored = null;
      try { stored = localStorage.getItem(SCHED_BASE_KEY); } catch (e) { /* blocked */ }
      if (stored !== sel.value) {
        sel.value = SCHED_BASE;
        toast('Could not switch base: this browser is blocking site storage.', 'bad');
        return;
      }
      location.reload();
    });
  }
  const tab = document.querySelector('#schedApp [data-tab="omtickets"]');
  if (tab) tab.textContent = SCHED_LABEL + ' Tickets';
  const ibox = document.getElementById('njcBaseNote');
  if (ibox) ibox.textContent = SCHED_LABEL;
}

// Airtable table ids -> the proxy's symbolic names. The client may never send a raw tbl… id;
// the proxy rejects the request before it authenticates if it sees one.
const SYM = {
  tblny4UUKq8OIHQlw: 'site_visits',
  tbl2wqnfM0eDa8M7P: 'job_cards',
  tblYXKBqfN4zituh1: 'people',
  tblWSJlbiGWlZ6yGL: 'activity_log',
  tblljzSDboKGUJAXg: 'clients',
  tblLZ7zJFusjwUkbU: 'costing',
  People: 'people',            // the tickets module refers to People by name
};

function symbolFor(table) {
  const s = SYM[table];
  if (!s) throw new Error(`Table "${table}" is not available to this application.`);
  return s;
}

async function atGet(table, fields) {
  const r = await TX.list(SCHED_BASE, symbolFor(table), {
    fields: (fields && fields.length) ? fields : undefined,
    pageSize: 100,
    returnFieldsByFieldId: true,
  });
  return r.records || [];
}

async function atCreate(table, fields /* , typecast */) {
  // typecast is deliberately ignored — the proxy validates against the live schema instead,
  // and rejects an invalid value by name rather than silently coercing it.
  const r = await TX.api({
    op: 'create', base: SCHED_BASE, table: symbolFor(table), fields,
    params: { returnFieldsByFieldId: true },
  });
  return (r.records || [])[0];
}

async function atUpdate(table, id, fields /* , typecast */) {
  const r = await TX.api({
    op: 'update', base: SCHED_BASE, table: symbolFor(table), recordId: id, fields,
    params: { returnFieldsByFieldId: true },
  });
  return (r.records || [])[0];
}

// ── tickets module ──
async function omPost(tableId, fields) {
  const r = await TX.api({
    op: 'create', base: SCHED_BASE, table: symbolFor(tableId), fields,
    params: { returnFieldsByFieldId: true },
  });
  return (r.records || [])[0];
}

async function omPatch(tableId, recId, fields) {
  const r = await TX.api({
    op: 'update', base: SCHED_BASE, table: symbolFor(tableId), recordId: recId, fields,
    params: { returnFieldsByFieldId: true },
  });
  return (r.records || [])[0];
}

async function omFetchAll(tableId, fieldIds, byId) {
  const r = await TX.list(SCHED_BASE, symbolFor(tableId), {
    fields: (fieldIds && fieldIds.length) ? fieldIds : undefined,
    pageSize: 100,
    returnFieldsByFieldId: !!byId,
  });
  return r.records || [];
}

async function omFetchFiltered(tableId) {
  const r = await TX.list(SCHED_BASE, symbolFor(tableId), {
    pageSize: 100, returnFieldsByFieldId: true,
  });
  const all = r.records || [];
  all.sort((a, b) => new Date(b.createdTime) - new Date(a.createdTime)); // newest first
  return all;
}

/* ============================================================
   TAGEX O&M — Site Visit Scheduler
   Base: SCHED_BASE (O&M or RES)  ·  Table: Site Visits (tblny4UUKq8OIHQlw)
   Live Airtable REST read/write. SAST (UTC+2, no DST).
   ============================================================ */
"use strict";

const T = {
  visits: "tblny4UUKq8OIHQlw",
  jobcards: "tbl2wqnfM0eDa8M7P",
  people: "tblYXKBqfN4zituh1",
  activity: "tblWSJlbiGWlZ6yGL"
};
// Field IDs — Site Visits
const F = {
  subject:"fldl6AeZcPmO9gVj9", jobcard:"fldgtKHwY1VcJHT0s",
  start:"fldDB3DUqHvADw0op", end:"fldaC9cFqOIpPKhDn", duration:"fldUG6X7k2ZCaqOQ3",
  tech:"fld7pIfI0kICxP61v", attendees:"fldRHOylDslXsbFJ1",
  vtype:"fldu5Aou8gQZoG38h", status:"fldEoAd9YkLfCIBDj", priority:"fldRIJWIwdEFfDams",
  notes:"flddCyyVn6w0h5y0H", createdBy:"fldNj9om7JzeyY1Uy", visitId:"fldkpn9x6pM0wXXdz",
  // A visit raised from a ticket carries it. Every visit that predates tickets has none, so
  // nothing below may assume it is there.
  ticket:"fldXKl0jI6lbIvj4u",
  // Round-trip kilometres for the visit; the ticket list totals them per ticket. Created on
  // 29 Oct 2026, after RES was copied, so the id is per base.
  km: SCHED_BASE==='RES' ? "fldRYldxyfcuK7wCu" : "fld6hkVkjUjbT0k9A"
};
// Field IDs — Job Cards
// clientName is a LOOKUP: it holds names, not record ids, and cannot be written to a link
// field. client is the link itself, and is what a new ticket needs.
const JC = { ref:"fld0epAfApDO5Cxyv", title:"fldaNMYaVBdw4rxho", clientName:"fldsgE29yrzxXwn4d", client:"fldd22cBqRMjzsPet", site:"fldUhpNu8fh16J0Gb", status:"fldNoL4FzEHcT027I", owner:"fldzwUxqqTvMDwDak" };
// Field IDs — People
const P = { name:"fldtNDc2YQVZHxS4Q", role:"fldkYZozR0QGOf4pA", email:"fldWkXEQLmJ3TMAwh" };
// Field IDs — Activity Log
const AL = { update:"fldcciRgQcM8gPwBR", jobcard:"fldq3dlkkE6lRd9za", actionType:"fld3Im7LzAcn6ckQe" };

// Visit Type colour map (mirrors Airtable singleSelect colours)
const TYPE_COLOR = {
  "Site Inspection":"#4aa3ff","Fault Investigation":"#ff9f43","Maintenance":"#3ecf8e",
  "Emergency Callout":"#ef5d5d","Installation":"#b07cff","Commissioning":"#f0c000",
  "Warranty Assessment":"#37c5d6","Client Meeting":"#5ed98a","COC Inspection":"#ff7cc0",
  // Last, not first. VISIT_TYPES is derived from these keys in order, so putting it first
  // also made it the default for every ordinary visit -- and made "the ticket's visit type was
  // ignored" look exactly like success. Its colour is unlike the others on purpose: a return
  // trip is a cost and should be visible as one on the calendar.
  "Return Visit":"#e0457b",
  "Engineering Assessment":"#9aa3ad"
};
const STATUS_COLOR = {
  "Draft":"#9aa3ad","Scheduled":"#4aa3ff","Confirmed":"#3ecf8e","In Progress":"#f0c000",
  "Completed":"#5ed98a","Cancelled":"#ef5d5d","Rescheduled":"#ff9f43"
};
const ACTIVE_STATUSES = ["Scheduled","Confirmed","In Progress"]; // for conflict detection
// Named so scripts/verify-selects.js can read it and compare against the live schema. It was
// an inline literal, which is exactly how a fourth option gets added here and nowhere else.
const VISIT_PRIS = ["Low","Normal","High","Urgent"];

// The ticket vocabularies, named here so the visit modal and the New Ticket form cannot drift
// apart. The form in index.html still spells them out; test/ticket-harness.html checks the two
// lists against each other, which is what stops a category being added to one and not the other.
const TKT_CATEGORIES = ['Inverter Fault','Battery Fault','Grid / Eskom Fault',
  'Solar Production Issue','Communication Failure','Monitoring Offline',
  'Preventative Maintenance','Emergency Callout','Warranty Claim','General Support'];
// [value written to Airtable, label shown]. Portal / Monitoring Alarm is too long for the chip.
const TKT_CHANNELS = [['WhatsApp','WhatsApp'],['Email','Email'],['Phone Call','Phone Call'],
  ['Site Walk-in','Site Walk-in'],['Portal / Monitoring Alarm','Portal / Alarm'],
  ['Internal','Internal']];
const VISIT_TYPES = Object.keys(TYPE_COLOR);
const STATUSES = Object.keys(STATUS_COLOR);

// ---------- state ----------
// PAT removed — all access is through the session proxy.
let DATA = { visits:[], jobcards:[], people:[] };
let peopleById = {}, jobcardById = {};
let curView = "month";
let cursor = new Date();             // anchor date
let editingId = null;                // visit record id being edited (null = new)
let pendingConflictOverride = false;

// ---------- DOM refs (assigned in DOMContentLoaded) ----------
let el = {};

// ============================================================
//  TIME HELPERS  (SAST = UTC+2, fixed)
// ============================================================
const SAST_OFFSET = 2 * 60; // minutes
function utcToSast(iso){ if(!iso) return null; const d=new Date(iso); return new Date(d.getTime()+SAST_OFFSET*60000); }
function sastFieldsToUtcISO(localStr){ // "2026-06-10T08:00" (wall clock SAST) -> UTC ISO
  if(!localStr) return null;
  const [datePart,timePart]=localStr.split("T");
  const [y,mo,da]=datePart.split("-").map(Number);
  const [h,mi]=timePart.split(":").map(Number);
  const utcMs=Date.UTC(y,mo-1,da,h,mi)-SAST_OFFSET*60000;
  return new Date(utcMs).toISOString();
}
function isoToLocalInput(iso){ // UTC ISO -> "YYYY-MM-DDTHH:MM" in SAST
  const d=utcToSast(iso); if(!d) return "";
  const p=n=>String(n).padStart(2,"0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth()+1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
function fmtTime(iso){ const d=utcToSast(iso); if(!d) return ""; const p=n=>String(n).padStart(2,"0"); return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`; }
function fmtDate(iso){ const d=utcToSast(iso); if(!d) return ""; const p=n=>String(n).padStart(2,"0"); return `${p(d.getUTCDate())}/${p(d.getUTCMonth()+1)}/${d.getUTCFullYear()}`; }
function fmtDateTime(iso){ return fmtDate(iso)+" "+fmtTime(iso); }
// day key in SAST for bucketing
function dayKey(iso){ const d=utcToSast(iso); if(!d) return ""; const p=n=>String(n).padStart(2,"0"); return `${d.getUTCFullYear()}-${p(d.getUTCMonth()+1)}-${p(d.getUTCDate())}`; }
function dateToKey(d){ const p=n=>String(n).padStart(2,"0"); return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`; }
const MONTHS=["January","February","March","April","May","June","July","August","September","October","November","December"];
const DOW=["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];

// helpers for reading singleSelect / lookup
const selName=v=>(v&&typeof v==="object")?v.name:(v||"");
const arr1=v=>Array.isArray(v)?(v[0]||""):(v||"");
const joinArr=v=>Array.isArray(v)?v.join(", "):String(v||"");

// ============================================================
//  LOAD
// ============================================================
async function loadAll(silent){
  if(!silent) setConn("Loading…",true);
  const [visits,jobcards,people]=await Promise.all([
    atGet(T.visits,[F.subject,F.jobcard,F.start,F.end,F.duration,F.tech,F.attendees,F.vtype,F.status,F.priority,F.notes,F.createdBy,F.visitId,F.ticket,F.km]),
    atGet(T.jobcards,[JC.ref,JC.title,JC.clientName,JC.client,JC.site,JC.status,JC.owner]),
    atGet(T.people,[P.name,P.role,P.email])
  ]);
  DATA.visits=visits; DATA.jobcards=jobcards; DATA.people=people;
  peopleById={}; people.forEach(r=>peopleById[r.id]=r.fields[P.name]||"(unnamed)");
  jobcardById={}; jobcards.forEach(r=>jobcardById[r.id]=r.fields);
  setConn(`Live · ${visits.length} visits · ${new Date().toLocaleTimeString("en-ZA",{hour:"2-digit",minute:"2-digit"})}`,true);
}

// Full refresh: reload Airtable data + re-render current view
async function doRefresh(){
  const btn=document.getElementById("refreshBtn");
  btn.classList.add("spinning"); btn.textContent="Refreshing…";
  try{
    await loadAll(true);
    refreshAllViews();
    toast("Data refreshed","ok");
  }catch(err){
    toast("Refresh failed: "+err.message,"bad");
    setConn("Error — retry",false);
  }finally{
    btn.classList.remove("spinning"); btn.textContent="↻ Refresh";
  }
}

// Auto-refresh every 60 seconds (keeps calendar live for all users)
let _autoRefreshTimer;
function startAutoRefresh(){
  clearInterval(_autoRefreshTimer);
  _autoRefreshTimer=setInterval(()=>{
    if(document.visibilityState==="visible" && TX.isSignedIn()){
      loadAll(true).then(refreshAllViews)
        .catch(()=>{});
    }
  },60000);
}

// normalised visit object
function normVisit(rec){
  const f=rec.fields;
  const techIds=f[F.tech]||[];
  return {
    id:rec.id, subject:f[F.subject]||"", jcIds:f[F.jobcard]||[],
    start:f[F.start]||null, end:f[F.end]||null,
    techIds, techNames:techIds.map(i=>peopleById[i]||"?"),
    attIds:f[F.attendees]||[],
    type:selName(f[F.vtype]), status:selName(f[F.status]), priority:selName(f[F.priority]),
    notes:f[F.notes]||"", visitId:f[F.visitId]||"",
    ticketIds:f[F.ticket]||[],
    km: typeof f[F.km]==="number" ? f[F.km] : null
  };
}
function jcLabel(jcId){ const f=jobcardById[jcId]; if(!f) return "(no JC)"; return (f[JC.ref]||"")+" — "+(f[JC.title]||""); }
function jcRef(jcId){ const f=jobcardById[jcId]; return f?(f[JC.ref]||""):""; }
function jcClient(jcId){ const f=jobcardById[jcId]; return f?joinArr(f[JC.clientName]):""; }
const OWNER_CATS=["PPA","SUB-RES","SUB-C&I","DIRECT-PURC"];
function jcOwner(jcId){ const f=jobcardById[jcId]; return f?joinArr(f[JC.owner]):""; }
function jcSite(jcId){ const f=jobcardById[jcId]; return f?joinArr(f[JC.site]):""; }

// apply filters
function filteredVisits(){
  const tech=el.filterTech.value, st=el.filterStatus.value, q=el.filterSearch.value.trim().toLowerCase();
  const own=(el.filterOwner&&el.filterOwner.value)||"";
  return DATA.visits.map(normVisit).filter(v=>{
    if(!v.start) return false;
    // Always exclude Cancelled visits from calendar unless user explicitly filters for them
    if(v.status==="Cancelled" && st!=="Cancelled") return false;
    if(tech && !v.techIds.includes(tech)) return false;
    if(st && v.status!==st) return false;
    if(own && jcOwner(v.jcIds[0])!==own) return false;
    if(q){
      const hay=(v.subject+" "+v.jcIds.map(jcLabel).join(" ")+" "+v.jcIds.map(jcClient).join(" ")+" "+v.jcIds.map(jcSite).join(" ")+" "+v.jcIds.map(jcOwner).join(" ")).toLowerCase();
      if(!hay.includes(q)) return false;
    }
    return true;
  });
}

// ============================================================
//  RENDER — period label + dispatch
// ============================================================
function render(){
  if(curView==="month") renderMonth();
  else if(curView==="week") renderWeek();
  else renderDay();
}
function setPeriod(txt){ el.periodLabel.textContent=txt; }
// Re-render BOTH the calendar and the Workload after any data change,
// regardless of which top-level tab is active (Workload is a tab, not a curView).
function refreshAllViews(){ refreshFilters(); render(); try{ renderDashboard(); }catch(e){} }

// ---------- MONTH ----------
function renderMonth(){
  setPeriod(`${MONTHS[cursor.getMonth()]} ${cursor.getFullYear()}`);
  const vis=filteredVisits();
  const byDay={}; vis.forEach(v=>{ const k=dayKey(v.start); (byDay[k]=byDay[k]||[]).push(v); });
  Object.values(byDay).forEach(a=>a.sort((x,y)=>new Date(x.start)-new Date(y.start)));

  const first=new Date(cursor.getFullYear(),cursor.getMonth(),1);
  const startGrid=new Date(first); startGrid.setDate(1-first.getDay());
  const todayKey=dateToKey(new Date());

  let h=`<div class="month"><div class="dow">${DOW.map(d=>`<div>${d}</div>`).join("")}</div><div class="weeks">`;
  let d=new Date(startGrid);
  for(let w=0;w<6;w++){
    h+=`<div class="week">`;
    for(let i=0;i<7;i++){
      const k=dateToKey(d);
      const dim=d.getMonth()!==cursor.getMonth()?"dim":"";
      const today=k===todayKey?"today":"";
      const evs=byDay[k]||[];
      let evHtml="";
      evs.forEach(v=>{
        const c=TYPE_COLOR[v.type]||"#9aa3ad";
        evHtml+=`<div class="ev" draggable="true" data-id="${v.id}" style="background:${c}" title="${esc(v.subject)}${v.jcIds[0]&&jcOwner(v.jcIds[0])?' — Owner: '+esc(jcOwner(v.jcIds[0])):''}">
          <span class="t">${fmtTime(v.start)}</span><span class="label-txt">${esc(v.techNames[0]||v.type||v.subject)}${v.jcIds[0]&&jcClient(v.jcIds[0])?' · '+esc(jcClient(v.jcIds[0])):''}</span></div>`;
      });
      h+=`<div class="cell ${dim} ${today}" data-date="${k}">
        <span class="dnum">${d.getDate()}</span>${evHtml}</div>`;
      d.setDate(d.getDate()+1);
    }
    h+=`</div>`;
  }
  h+=`</div>`;
  el.calHost.innerHTML=h;
  wireMonthInteractions();
}

function wireMonthInteractions(){
  el.calHost.querySelectorAll(".cell").forEach(cell=>{
    cell.addEventListener("click",e=>{
      if(e.target.closest(".ev")) return;
      openVisitModal(null,{date:cell.dataset.date});
    });
    cell.addEventListener("dragover",e=>{e.preventDefault();cell.classList.add("drop");});
    cell.addEventListener("dragleave",()=>cell.classList.remove("drop"));
    cell.addEventListener("drop",async e=>{
      e.preventDefault();cell.classList.remove("drop");
      const id=e.dataTransfer.getData("text/id");
      if(id) await rescheduleToDate(id,cell.dataset.date);
    });
  });
  el.calHost.querySelectorAll(".ev").forEach(ev=>{
    ev.addEventListener("click",e=>{e.stopPropagation();openDetail(ev.dataset.id);});
    ev.addEventListener("dragstart",e=>e.dataTransfer.setData("text/id",ev.dataset.id));
  });
}

// ---------- WEEK / DAY (time grid) ----------
function startOfWeek(d){ const s=new Date(d); s.setDate(d.getDate()-d.getDay()); s.setHours(0,0,0,0); return s; }
const DAY_START=6, DAY_END=20; // 06:00–20:00 visible
function renderWeek(){ renderTimeGrid(7); }
function renderDay(){ renderTimeGrid(1); }

function renderTimeGrid(ncols){
  const days=[];
  if(ncols===7){ const s=startOfWeek(cursor); for(let i=0;i<7;i++){ const dd=new Date(s); dd.setDate(s.getDate()+i); days.push(dd);} 
    setPeriod(`${days[0].getDate()} ${MONTHS[days[0].getMonth()].slice(0,3)} – ${days[6].getDate()} ${MONTHS[days[6].getMonth()].slice(0,3)} ${days[6].getFullYear()}`);
  } else { const dd=new Date(cursor); dd.setHours(0,0,0,0); days.push(dd); setPeriod(`${DOW[dd.getDay()]} ${dd.getDate()} ${MONTHS[dd.getMonth()]} ${dd.getFullYear()}`); }

  const vis=filteredVisits();
  const todayKey=dateToKey(new Date());
  const colTmpl=`70px repeat(${days.length},1fr)`;

  let head=`<div class="tg-head" style="grid-template-columns:${colTmpl}"><div class="corner"></div>`;
  days.forEach(dd=>{ const t=dateToKey(dd)===todayKey?"today":""; head+=`<div class="col ${t}"><div class="w">${DOW[dd.getDay()]}</div><div class="d">${dd.getDate()}</div></div>`; });
  head+=`</div>`;

  // body grid
  let grid=`<div class="tg-grid" style="grid-template-columns:${colTmpl}">`;
  // hour label column
  grid+=`<div class="hour-col">`;
  for(let hh=DAY_START;hh<DAY_END;hh++) grid+=`<div class="hour-lbl">${String(hh).padStart(2,"0")}:00</div>`;
  grid+=`</div>`;
  // day columns
  days.forEach(dd=>{
    const k=dateToKey(dd);
    grid+=`<div class="day-col" data-date="${k}">`;
    for(let hh=DAY_START;hh<DAY_END;hh++) grid+=`<div class="slot" data-date="${k}" data-hour="${hh}"></div>`;
    // events for this day
    const dayVis=vis.filter(v=>dayKey(v.start)===k);
    // conflict map (per tech overlap)
    dayVis.forEach(v=>{
      const sd=utcToSast(v.start), ed=v.end?utcToSast(v.end):new Date(sd.getTime()+3600000);
      const sH=sd.getUTCHours()+sd.getUTCMinutes()/60;
      const eH=ed.getUTCHours()+ed.getUTCMinutes()/60;
      const top=(Math.max(sH,DAY_START)-DAY_START)*52;
      const height=Math.max(22,(Math.min(eH,DAY_END)-Math.max(sH,DAY_START))*52-2);
      const c=TYPE_COLOR[v.type]||"#9aa3ad";
      const conf=hasConflict(v,dayVis)?"conflict":"";
      grid+=`<div class="tev ${conf}" data-id="${v.id}" style="top:${top}px;height:${height}px;background:${c}">
        <div class="ttime">${fmtTime(v.start)}${v.end?"–"+fmtTime(v.end):""}</div>
        <div>${esc(jcRef(v.jcIds[0])||v.subject)}</div>
        <div style="font-size:10px;opacity:.85;font-weight:600">${v.jcIds[0]&&jcClient(v.jcIds[0])?esc(jcClient(v.jcIds[0])):""}</div>
        <div style="font-size:10px;opacity:.7">${esc(v.techNames.join(", "))}</div></div>`;
    });
    grid+=`</div>`;
  });
  grid+=`</div>`;

  el.calHost.innerHTML=`<div class="timegrid">${head}<div class="tg-body">${grid}</div></div>`;
  // wire
  el.calHost.querySelectorAll(".slot").forEach(s=>{
    s.addEventListener("click",()=>openVisitModal(null,{date:s.dataset.date,hour:+s.dataset.hour}));
  });
  el.calHost.querySelectorAll(".tev").forEach(t=>{
    t.addEventListener("click",e=>{e.stopPropagation();openDetail(t.dataset.id);});
  });
}

function hasConflict(v,sameDay){
  if(!ACTIVE_STATUSES.includes(v.status)) return false;
  const s=new Date(v.start).getTime(), e=v.end?new Date(v.end).getTime():s+3600000;
  return sameDay.some(o=>{
    if(o.id===v.id) return false;
    if(!ACTIVE_STATUSES.includes(o.status)) return false;
    if(!o.techIds.some(t=>v.techIds.includes(t))) return false;
    const os=new Date(o.start).getTime(), oe=o.end?new Date(o.end).getTime():os+3600000;
    return s<oe && os<e;
  });
}

// ============================================================
//  VISIT MODAL (Outlook-style invite)
// ============================================================
// Overlays must be attached INSIDE the scheduler container, not to document.body.
// Every scheduler rule is scoped `.mod-scheduler …` and the custom properties (--card,
// --line2, --accent) are declared on that container too. A modal parented to <body> matches
// none of them and resolves no variables, so it renders as an invisible unstyled div —
// which looks exactly like the New Visit button doing nothing.
//
// .modal-bg is position:fixed, and an absolutely-positioned ancestor does not create a
// containing block for fixed children, so it still covers the viewport from in here.
function overlayHost() {
  return document.getElementById('modScheduler') || document.body;
}

// ── Spares ─────────────────────────────────────────────────────────────────
//
// The catalogue is the Palladium Stock Master, which is also what the warehouse raises
// picking slips against. Loaded once, on the first open, because it is thousands of rows and
// most visits never ask for it.
let STOCK=null, stockLoading=null;
let modalTicketId=null;      // the ticket the open modal belongs to, if any
let modalSpares=[];          // newly chosen here: [{id, code, desc, unit, qty}]
// Already asked for on the ticket and not yet tied to a visit. Saving this visit adopts them,
// so they are shown rather than left invisible -- a technician looking at an empty list would
// otherwise add the same parts again.
let modalExisting=[];

// Read off the live PALLADIUM STOCK table, not guessed from the C&I Stock Items shape.
// "Item Description" and "Unit" are that other table's names; here the human-readable one is
// Product Name (filled on all 1,557 rows) and the unit is Unit of Measure. Getting these
// wrong showed a picker of bare codes with no description to search on.
// scripts/verify-selects.js checks them against the live schema.
const STK_F={ code:'Palladium Stock Code', desc:'Product Name', unit:'Unit of Measure' };

async function loadStock(){
  if(STOCK) return STOCK;
  if(stockLoading) return stockLoading;
  stockLoading=(async()=>{
    const r=await TX.list('STK','stock_items',{pageSize:100});
    STOCK=(r.records||[]).map(rec=>({
      id:rec.id,
      code:String(rec.fields[STK_F.code]||'').trim(),
      desc:String(rec.fields[STK_F.desc]||'').trim(),
      unit:String(rec.fields[STK_F.unit]||'').trim(),
    })).filter(x=>x.code||x.desc);
    return STOCK;
  })();
  try{ return await stockLoading; } finally { stockLoading=null; }
}

/** What is already on the list, then what is being added now. */
function renderSpareLines(wrap){
  const host=wrap.querySelector('#mSpareLines'); if(!host) return;
  // Not editable here: these are saved records, and this form is about the visit. They are
  // changed on the ticket, which is where they were asked for.
  const already=modalExisting.map((l)=>
    `<div class="om-spare om-spare-have">
       <div class="om-sparetxt"><b>${esc(l.code)}</b><span>${esc(l.desc)}</span></div>
       <div class="om-stepper"><span class="om-qty">${l.qty}</span>
         <span class="om-hint" style="margin:0">already requested</span></div>
     </div>`).join('');
  const staged=modalSpares.map((l,i)=>
    `<div class="om-spare">
       <div class="om-sparetxt"><b>${esc(l.code)}</b><span>${esc(l.desc)}</span></div>
       <div class="om-stepper">
         <button type="button" class="om-step" data-spare="dec" data-i="${i}" aria-label="One fewer">\u2212</button>
         <span class="om-qty">${l.qty}</span>
         <button type="button" class="om-step" data-spare="inc" data-i="${i}" aria-label="One more">+</button>
         <button type="button" class="om-step om-x" data-spare="rm" data-i="${i}" aria-label="Remove">\u00d7</button>
       </div>
     </div>`).join('');
  host.innerHTML=(already+staged)
    ||'<div class="om-empty" style="padding:10px">Nothing listed yet.</div>';
}

function wireSpares(wrap){
  const sel=wrap.querySelector('#mSpareSel');
  const msg=wrap.querySelector('#mSpareMsg');

  wrap.querySelector('#mSpareLines').addEventListener('click',(e)=>{
    const b=e.target.closest('[data-spare]'); if(!b) return;
    const i=+b.dataset.i, line=modalSpares[i]; if(!line) return;
    if(b.dataset.spare==='inc') line.qty+=1;
    else if(b.dataset.spare==='dec') line.qty=Math.max(1,line.qty-1);
    else modalSpares.splice(i,1);
    renderSpareLines(wrap);
  });

  sel.addEventListener('change',()=>{
    const item=(STOCK||[]).find(x=>x.id===sel.value);
    if(!item) return;
    const have=modalSpares.find(l=>l.id===item.id);
    // Choosing the same part twice means two of it, not a second line saying the same thing.
    if(have) have.qty+=1;
    else modalSpares.push({id:item.id,code:item.code,desc:item.desc,unit:item.unit,qty:1});
    sel.value='';
    renderSpareLines(wrap);
  });

  // What the ticket has already asked for, so the list is not a lie by omission.
  spareAll().then((rows)=>{
    modalExisting=rows
      .filter(sp=>[].concat(sp.fields[TKS.ticket]||[]).includes(modalTicketId)
        && !([].concat(sp.fields[TKS.visit]||[]).length))
      .map(sp=>({ code:omFstr(sp.fields,TKS.code), desc:omFstr(sp.fields,TKS.desc),
        qty:sp.fields[TKS.qtyReq]==null?1:sp.fields[TKS.qtyReq] }));
    renderSpareLines(wrap);
  }).catch(()=>{ /* the ticket screen reports this; the modal simply shows nothing extra */ });

  // Filled on first open, not on page load: most visits never touch it.
  msg.textContent='Loading the stock catalogue\u2026';
  loadStock().then((rows)=>{
    sel.innerHTML='<option value="">\u2014 search the stock catalogue \u2014</option>'
      +rows.map(x=>`<option value="${esc(x.id)}">${esc(x.code+(x.desc?' \u2014 '+x.desc:''))}</option>`).join('');
    TX.pick.scan(wrap);
    msg.textContent=rows.length+' item'+(rows.length===1?'':'s')+' \u00b7 type a code or a description';
  }).catch((e)=>{
    // A picker that silently shows nothing looks like an empty catalogue.
    msg.innerHTML='<span class="om-err">The stock catalogue could not be read: '+esc(TX.errorText(e))+'</span>';
  });
}

/** Previous visits on this ticket, shown in the modal so nobody re-books the same trip. */
function ticketHistoryHtml(ticketId){
  const prior=DATA.visits.map(normVisit)
    .filter(v=>v.ticketIds.includes(ticketId))
    .sort((a,b)=>String(a.start).localeCompare(String(b.start)));
  if(!prior.length) return '<div class="om-empty" style="padding:10px">No earlier visits on this ticket.</div>';
  return prior.map(v=>`<div class="om-tli"><div class="om-tld g"></div>
    <div class="om-tlt">${esc(fmtDate(v.start))} ${esc(fmtTime(v.start))} \u00b7 <span style="color:var(--accent)">${esc(v.type||'')}</span> \u00b7 ${esc(v.status||'')}</div>
    <div class="om-tltx">${esc(v.techNames.join(', ')||'unassigned')}${v.notes?' \u2014 '+esc(v.notes):''}</div></div>`).join('');
}

function openVisitModal(visitId, preset){
  editingId=visitId; pendingConflictOverride=false;
  const v=visitId?normVisit(DATA.visits.find(r=>r.id===visitId)):null;
  preset=preset||{};

  // defaults
  let startLocal, endLocal;
  if(v){ startLocal=isoToLocalInput(v.start); endLocal=isoToLocalInput(v.end); }
  else {
    const h=preset.hour!=null?preset.hour:9;
    const dpart=preset.date||dateToKey(new Date());
    startLocal=`${dpart}T${String(h).padStart(2,"0")}:00`;
    endLocal=`${dpart}T${String(Math.min(h+2,23)).padStart(2,"0")}:00`;
  }

  const jcOptions=DATA.jobcards
    .slice().sort((a,b)=>String(b.fields[JC.ref]).localeCompare(String(a.fields[JC.ref])))
    .map(r=>{const cl=joinArr(r.fields[JC.clientName]);const ow=joinArr(r.fields[JC.owner]);return `<option value="${r.id}" ${v&&v.jcIds[0]===r.id?"selected":""}>${esc((r.fields[JC.ref]||"")+" — "+(r.fields[JC.title]||"")+(cl?" · "+cl:"")+(ow?" ["+ow+"]":""))}</option>`;}).join("");
  const wantTech=v?v.techIds[0]:(preset.techId||"");
  const techOptions=`<option value="">— select —</option>`+DATA.people
    .map(r=>`<option value="${r.id}" ${r.id===wantTech?"selected":""}>${esc(r.fields[P.name]||"")}</option>`).join("");
  const attOptions=DATA.people.map(r=>`<label><input type="checkbox" value="${r.id}" ${v&&v.attIds.includes(r.id)?"checked":""}> ${esc(r.fields[P.name]||"")}</label>`).join("");
  // A preset only applies to a NEW visit; editing an existing one always shows what it is.
  const wantType=v?v.type:(preset.type||"");
  const wantPrio=v?v.priority:(preset.prio||"Normal");
  const typeOptions=VISIT_TYPES.map(t=>`<option ${t===wantType?"selected":""}>${t}</option>`).join("");
  // Four, matching Site Visits -> Priority in Airtable and the ticket form, so a ticket
  // pre-fills its visit one for one.
  const prioOptions=VISIT_PRIS
    .map(p=>`<option ${p===wantPrio?"selected":""}>${p}</option>`).join("");
  const statusOptions=STATUSES.map(s=>`<option ${v?(v.status===s?"selected":""):(s==="Scheduled"?"selected":"")}>${s}</option>`).join("");

  // The block is the ticket behind this visit, whichever way the modal was opened.
  //
  //   a ticket is already linked  ->  edit it, pre-filled from the record
  //   no ticket yet               ->  saving raises one
  //
  // It was create-only at first, which left no way to fill in the details of a ticket raised
  // from the calendar without going and finding it on the tickets screen.
  const linkedTicketId = preset.ticketId || (v && v.ticketIds && v.ticketIds[0]) || null;
  const tktMode = linkedTicketId ? 'edit' : 'create';
  const showTicket = TX.can('tickets', linkedTicketId ? 'edit' : 'create');
  const raisesTicket = showTicket;
  const catOptions = TKT_CATEGORIES
    .map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join("");
  const chanChips = TKT_CHANNELS.map(([val,lab])=>
    `<div class="om-chanopt${val==='Internal'?' sel':''}" data-v="${esc(val)}">${esc(lab)}</div>`).join("");
  const nowLocal = isoToLocalInput(new Date().toISOString());

  const wrap=document.createElement("div");
  wrap.className="modal-bg"; wrap.id="modalBg";
  wrap.innerHTML=`<div class="modal">
    <div class="mh"><div class="ic">📅</div><h2>${visitId?"Edit Site Visit":"Schedule Site Visit"}</h2><button class="x" id="mClose">×</button></div>
    <div class="mbody">
      <div class="fld"><label>Meeting Subject</label><input id="mSubject" value="${v?esc(v.subject):""}" placeholder="Auto-fills from Job Card"></div>
      <div class="fld"><label>Job Card</label><select id="mJC" data-search="job cards"><option value="">— select job card —</option>${jcOptions}</select>
        <div id="mJCowner" style="font-family:ui-monospace,monospace;font-size:11px;color:var(--muted2);margin-top:5px;"></div></div>
      <div class="two">
        <div class="fld"><label>Start (SAST)</label><input type="datetime-local" id="mStart" value="${startLocal}"></div>
        <div class="fld"><label>End (SAST)</label><input type="datetime-local" id="mEnd" value="${endLocal}"></div>
      </div>
      <div class="two">
        <div class="fld"><label>Technician</label><select id="mTech">${techOptions}</select></div>
        <div class="fld"><label>Visit Type</label><select id="mType">${typeOptions}</select></div>
      </div>
      <div class="two">
        <div class="fld"><label>Priority</label><select id="mPrio">${prioOptions}</select></div>
        <div class="fld"><label>Status</label><select id="mStatus">${statusOptions}</select></div>
      </div>
      <div class="fld"><label>Additional Attendees</label><div class="multi">${attOptions||'<span style="color:var(--muted);font-size:12px;padding:6px">No people records found</span>'}</div></div>
      ${preset.ticketId?`
      <div class="fld"><label>Earlier visits on this ticket</label>
        <div class="om-hist">${ticketHistoryHtml(preset.ticketId)}</div>
        <div class="om-hint">Only the visits you are allowed to see. A colleague's visit on this ticket may not be listed.</div>
      </div>
      <div class="fld"><label>Spares to take</label>
        <div id="mSpareLines"></div>
        <select id="mSpareSel" data-search="stock items"><option value="">Loading\u2026</option></select>
        <div class="om-hint" id="mSpareMsg"></div>
      </div>`:""}
      <div class="fld"><label>Notes</label><textarea id="mNotes" placeholder="Scope, access notes, equipment…">${v?esc(v.notes):""}</textarea></div>
      <div class="fld"><label>Kilometres (round trip)</label><input type="number" id="mKm" min="0" step="0.1" inputmode="decimal" placeholder="e.g. 84" value="${v&&v.km!=null?esc(String(v.km)):""}"></div>
      ${raisesTicket?`
      <div class="mtkt" id="mTktBox" data-mode="${tktMode}" data-tkt="${linkedTicketId||''}">
        <div class="mtkt-ttl">Ticket Details
          <span id="mTktWhat">${tktMode==='edit'
            ? 'loading the ticket behind this visit\u2026'
            : 'there is no ticket yet \u2014 saving raises one, and everything here goes on it'}</span></div>
        <div class="two">
          <div class="fld"><label>Category</label>
            <select id="mCat"><option value="">— none —</option>${catOptions}</select></div>
          <div class="fld"><label>Reported at (SAST)</label>
            <input type="datetime-local" id="mReportedAt" value="${nowLocal}"></div>
        </div>
        <div class="fld"><label>How was this reported?</label>
          <div class="om-chans" id="mChanBox" data-v="Internal">${chanChips}</div></div>
        <div class="two">
          <div class="fld"><label>Who / which number or address</label>
            <input type="text" id="mChanDetail" placeholder="e.g. Oubaas 082 555 1234"></div>
          <div class="fld"><label>Reported by</label>
            <input type="text" id="mReportedBy" placeholder="Technician / client"></div>
        </div>
        <div class="two">
          <div class="fld"><label>Asset / Inverter</label><input type="text" id="mAsset"></div>
          <div class="fld"><label>Error Code</label><input type="text" id="mErr"></div>
        </div>
        <div class="om-hint" id="mTktHint">${tktMode==='edit'
          ? 'Changes here are saved to the ticket, not to the visit. The visit\u2019s own subject and notes stay separate.'
          : 'The visit subject and notes become the ticket\u2019s subject and description. Nothing here is required; the visit saves either way.'}</div>
      </div>`:""}
      <div class="conflict-warn hidden" id="mConflict"></div>
    </div>
    <div class="mfoot">
      ${visitId?`<button class="btn danger sm" id="mCancelVisit">Cancel Visit</button>`:""}
      <div class="grow"></div>
      <button class="btn ghost" id="mDiscard">Close</button>
      <button class="btn" id="mSave">${visitId?"Save Changes":"Save Visit"}</button>
    </div>
  </div>`;
  overlayHost().appendChild(wrap);

  const jcSel=wrap.querySelector("#mJC"), subj=wrap.querySelector("#mSubject");
  function autofill(){
    if(!jcSel.value){ const o=wrap.querySelector("#mJCowner"); if(o)o.textContent=""; return; }
    const f=jobcardById[jcSel.value];
    if(f && (!subj.value || subj.dataset.auto==="1")){ subj.value=(f[JC.ref]||"")+" - "+(f[JC.title]||""); subj.dataset.auto="1"; }
    const o=wrap.querySelector("#mJCowner");
    if(o){ const ow=jcOwner(jcSel.value), cl=jcClient(jcSel.value); o.innerHTML=[cl?"🏢 "+esc(cl):"",ow?'Owner: <span style="color:#a16207">'+esc(ow)+'</span>':""].filter(Boolean).join(" · "); }
  }
  if(!v && preset.jcId){ jcSel.value=preset.jcId; }
  modalTicketId=preset.ticketId||null;
  modalSpares=[]; modalExisting=[];
  if(modalTicketId){ renderSpareLines(wrap); wireSpares(wrap); }
  autofill();
  jcSel.addEventListener("change",autofill);
  TX.pick.scan(wrap);   // built after the page loaded, so it is scanned when it is built
  subj.addEventListener("input",()=>subj.dataset.auto="0");

  if(raisesTicket){
    // One row, its own state. omSelChan writes the New Ticket form's module-level variable,
    // which this must not touch.
    const chanBox=wrap.querySelector("#mChanBox");
    chanBox.addEventListener("click",e=>{
      const chip=e.target.closest(".om-chanopt"); if(!chip) return;
      chanBox.querySelectorAll(".om-chanopt").forEach(o=>o.classList.remove("sel"));
      chip.classList.add("sel");
      chanBox.dataset.v=chip.dataset.v;
    });

    // The category the visit type implies, unless somebody chooses one. Same map the raised
    // ticket used to apply silently -- now it is on screen and can be corrected before saving.
    //
    // An existing ticket's own category is never guessed over: marking it touched before the
    // record arrives stops a slow read being overwritten by the visit type.
    const cat=wrap.querySelector("#mCat"), typeSel=wrap.querySelector("#mType");
    if(tktMode==='edit') cat.dataset.touched="1";
    const syncCat=()=>{
      if(cat.dataset.touched==="1") return;
      cat.value=omCategoryForVisit(typeSel.value)||"";
    };
    cat.addEventListener("change",()=>cat.dataset.touched="1");
    typeSel.addEventListener("change",syncCat);
    syncCat();

    // Reported by follows the technician until somebody types over it.
    const rep=wrap.querySelector("#mReportedBy"), techSel=wrap.querySelector("#mTech");
    const syncRep=()=>{
      if(rep.dataset.touched==="1") return;
      rep.value=peopleById[techSel.value]||"";
    };
    rep.addEventListener("input",()=>rep.dataset.touched="1");
    techSel.addEventListener("change",syncRep);
    if(tktMode==='edit') rep.dataset.touched="1";
    syncRep();

    if(tktMode==='edit') omFillTicketBox(wrap,linkedTicketId);
  }

  wrap.querySelector("#mClose").onclick=closeModal;
  wrap.querySelector("#mDiscard").onclick=closeModal;
  wrap.addEventListener("click",e=>{ if(e.target===wrap) closeModal(); });
  wrap.querySelector("#mSave").onclick=()=>saveVisit(wrap);
  if(visitId){ wrap.querySelector("#mCancelVisit").onclick=()=>cancelVisit(visitId); }
}
/**
 * The ticket fields the visit modal edits, and where each one lives.
 *
 * A function, not a const: TK is declared further down the file, so a top-level array would
 * read it before its declaration had run and throw on load.
 */
function mtktFields(){
  return [
    ['#mCat',        'category',      TK.category],
    ['#mChanDetail', 'channelDetail', TK.channelDetail],
    ['#mReportedBy', 'reportedBy',    TK.reportedBy],
    ['#mAsset',      'asset',         TK.asset],
    ['#mErr',        'errCode',       TK.errCode],
  ];
}

/**
 * Fill the ticket block from the ticket this visit is linked to.
 *
 * Read after the modal is on screen rather than before it opens: the modal must appear at once
 * whether or not the ticket reads quickly, and a failed read must leave a form somebody can
 * still use rather than an empty one that looks broken.
 */
async function omFillTicketBox(wrap,ticketId){
  const what=wrap.querySelector("#mTktWhat");
  try{
    const rec=await tktGet(ticketId);
    if(!rec) throw new Error('it could not be read');
    if(!document.body.contains(wrap)) return;      // closed while we were reading
    const f=rec.fields;
    for(const [sel,,fid] of mtktFields()){
      const el=wrap.querySelector(sel);
      if(el) el.value=omFstr(f,fid)||"";
    }
    const chanBox=wrap.querySelector("#mChanBox");
    const chan=omFstr(f,TK.channel)||"";
    if(chan){
      chanBox.dataset.v=chan;
      chanBox.querySelectorAll(".om-chanopt").forEach(o=>
        o.classList.toggle("sel",o.dataset.v===chan));
    }
    const ra=wrap.querySelector("#mReportedAt");
    if(ra && f[TK.reportedAt]) ra.value=isoToLocalInput(f[TK.reportedAt]);
    // What it was, so saving can write only what changed.
    wrap.querySelector("#mTktBox").dataset.was=JSON.stringify(omReadTicketBox(wrap));
    if(what) what.textContent=(omFstr(f,TK.ref)||'this visit\u2019s ticket')
      +' \u00b7 '+(omFstr(f,TK.status)||'');
  }catch(e){
    if(what) what.textContent='the ticket could not be read: '+TX.errorText(e);
    // No baseline, so nothing is written back. Better than guessing every field changed.
    wrap.querySelector("#mTktBox").dataset.failed="1";
  }
}

/** The block's current values, in the shape collectModal returns. */
function omReadTicketBox(wrap){
  const out={
    channel: wrap.querySelector("#mChanBox").dataset.v || 'Internal',
    reportedAt: wrap.querySelector("#mReportedAt").value,
  };
  for(const [sel,key] of mtktFields()) out[key]=wrap.querySelector(sel).value.trim();
  return out;
}

/**
 * Write back whatever changed on an existing ticket.
 *
 * Only the fields that differ are sent. Sending all of them would rewrite a field a colleague
 * changed on the tickets screen while this modal sat open, which is the shape of the bug that
 * made booking a visit undo a status somebody had chosen by hand.
 *
 * @returns {{changed:string[], error?:string}}
 */
async function omSaveTicketFields(ticketId,now,was){
  const patch={}, changed=[];
  if(was.channel!==now.channel){ patch[TK.channel]=now.channel; changed.push('source'); }
  const wasAt=was.reportedAt?sastFieldsToUtcISO(was.reportedAt):'';
  const nowAt=now.reportedAt?sastFieldsToUtcISO(now.reportedAt):'';
  if(wasAt!==nowAt && nowAt){ patch[TK.reportedAt]=nowAt; changed.push('reported at'); }
  for(const [,key,fid] of mtktFields()){
    if((was[key]||'')!==(now[key]||'')){ patch[fid]=now[key]||''; changed.push(key); }
  }
  if(!changed.length) return { changed:[] };
  try{
    await tktUpdate(ticketId,patch);
    return { changed };
  }catch(e){ return { changed:[], error:e.message }; }
}

function closeModal(){ const m=document.getElementById("modalBg"); if(m) m.remove(); editingId=null; }

function collectModal(wrap){
  const atts=[...wrap.querySelectorAll(".multi input:checked")].map(c=>c.value);
  return {
    subject:wrap.querySelector("#mSubject").value.trim(),
    jcId:wrap.querySelector("#mJC").value,
    start:wrap.querySelector("#mStart").value,
    end:wrap.querySelector("#mEnd").value,
    techId:wrap.querySelector("#mTech").value,
    type:wrap.querySelector("#mType").value,
    prio:wrap.querySelector("#mPrio").value,
    status:wrap.querySelector("#mStatus").value,
    atts, notes:wrap.querySelector("#mNotes").value.trim(),
    km:(wrap.querySelector("#mKm")||{value:""}).value.trim(),
    // Absent when editing a visit, or when it was booked from a ticket: both cases leave the
    // ticket alone, so there is nothing to collect.
    tkt: wrap.querySelector("#mTktBox") ? Object.assign(omReadTicketBox(wrap),{
      mode: wrap.querySelector("#mTktBox").dataset.mode,
      ticketId: wrap.querySelector("#mTktBox").dataset.tkt || '',
      // Absent when the ticket could not be read; nothing is written back without it.
      was: wrap.querySelector("#mTktBox").dataset.was || '',
    }) : null,
  };
}

async function saveVisit(wrap){
  const m=collectModal(wrap);
  if(!m.jcId){ toast("Select a Job Card first","bad"); return; }
  if(!m.start||!m.end){ toast("Start and End are required","bad"); return; }
  const startISO=sastFieldsToUtcISO(m.start), endISO=sastFieldsToUtcISO(m.end);
  if(new Date(endISO)<=new Date(startISO)){ toast("End must be after Start","bad"); return; }

  // ---- conflict detection ----
  if(m.techId && ACTIVE_STATUSES.includes(m.status) && !pendingConflictOverride){
    const sMs=new Date(startISO).getTime(), eMs=new Date(endISO).getTime();
    const clash=DATA.visits.map(normVisit).find(v=>{
      if(v.id===editingId) return false;
      if(!v.techIds.includes(m.techId)) return false;
      if(!ACTIVE_STATUSES.includes(v.status)) return false;
      const vs=new Date(v.start).getTime(), ve=v.end?new Date(v.end).getTime():vs+3600000;
      return sMs<ve && vs<eMs;
    });
    if(clash){
      const box=wrap.querySelector("#mConflict");
      box.classList.remove("hidden");
      box.innerHTML=`<span>⚠️</span><div><b>${esc(peopleById[m.techId]||"Technician")}</b> already assigned to
        <b>${esc(jcRef(clash.jcIds[0])||clash.subject)}</b> on ${fmtDateTime(clash.start)}.
        <div style="margin-top:8px;display:flex;gap:8px"><button class="btn sm" id="ovrBtn">Override &amp; save anyway</button></div></div>`;
      wrap.querySelector("#ovrBtn").onclick=()=>{ pendingConflictOverride=true; box.classList.add("hidden"); saveVisit(wrap); };
      return;
    }
  }

  const fields={
    [F.subject]:m.subject||((jobcardById[m.jcId]?.[JC.ref]||"")+" - "+(jobcardById[m.jcId]?.[JC.title]||"")),
    [F.jobcard]:[m.jcId],
    [F.start]:startISO,[F.end]:endISO,
    [F.vtype]:m.type,[F.priority]:m.prio,[F.status]:m.status,
    [F.notes]:m.notes
  };
  if(modalTicketId && !editingId) fields[F.ticket]=[modalTicketId];
  // Blank leaves a new visit without km; on an edit it clears what was there, as any field does.
  const kmN=Number(m.km);
  if(m.km!==''&&isFinite(kmN)&&kmN>=0) fields[F.km]=Math.round(kmN*10)/10;
  else if(m.km===''&&editingId) fields[F.km]=null;
  if(m.techId) fields[F.tech]=[m.techId]; else fields[F.tech]=[];
  fields[F.attendees]=m.atts;
  // Identity now comes from the signed-in session, not a prompt() the user typed once.
  if(!editingId) fields[F.createdBy]=TX.userEmail()||"unknown";

  const btn=wrap.querySelector("#mSave"); btn.disabled=true; btn.textContent="Saving…";
  try{
    let rec, action, msg;
    if(editingId){
      const before=normVisit(DATA.visits.find(r=>r.id===editingId));
      rec=await atUpdate(T.visits, editingId, fields, true);
      // reschedule detection
      if(before.start!==startISO || before.end!==endISO){
        action="Visit Rescheduled";
        msg=`Site visit moved from ${fmtDateTime(before.start)} to ${fmtDateTime(startISO)} (${m.subject||jcRef(m.jcId)})`;
      } else if(before.status!==m.status && m.status==="Completed"){
        action="Visit Completed"; msg=`Site visit completed by ${peopleById[m.techId]||"technician"} (${m.subject||jcRef(m.jcId)})`;
      } else { action=null; }
      // update local
      const idx=DATA.visits.findIndex(r=>r.id===editingId); if(idx>=0) DATA.visits[idx]=rec;
    } else {
      rec=await atCreate(T.visits, fields, true);
      DATA.visits.push(rec);
      action="Visit Scheduled";
      msg=`Site visit scheduled for ${fmtDateTime(startISO)} by ${TX.userName()||TX.userEmail()||"unknown"} (${m.subject||jcRef(m.jcId)})`;
    }
    if(action) await logActivity(m.jcId, action, msg);

    // ── the ticket side of a second visit ──────────────────────────────────
    // The visit is saved by this point. Anything that fails from here on is reported
    // precisely, because "save failed" over a visit that DID save is how someone ends up
    // booking it twice.
    let ticketProblems=[];
    let raisedRef='';

    let editedRef='';

    // The ticket block, whichever way the modal was opened:
    //
    //   a ticket is linked  ->  write back whatever changed on it
    //   none yet            ->  raise one for this visit
    //
    // An edit of a visit with no ticket raises one too. That is the only route to a ticket for
    // the visits booked before the app raised them automatically, short of a script.
    if(m.tkt && m.tkt.mode==='edit' && m.tkt.ticketId){
      // What the ticket held when the form was filled. Without it there is no way to tell
      // what changed, and writing every field would overwrite whatever the record actually
      // holds -- including anything a colleague changed while this modal sat open.
      let was=null;
      if(m.tkt.was){ try{ was=JSON.parse(m.tkt.was); }catch(e){ was=null; } }
      if(!was){
        ticketProblems.push('the ticket details, because the ticket could not be read');
      }else{
        const r=await omSaveTicketFields(m.tkt.ticketId,m.tkt,was);
        if(r.error) ticketProblems.push('the ticket details: '+r.error);
        else if(r.changed.length){
          editedRef=r.changed.join(', ');
          omTktData=[];
          try{
            await omPost(OM_T.ACT,{
              [OM_F.AL_NOTE]:'Ticket details changed from the visit on '+fmtDateTime(startISO)
                +': '+r.changed.join(', '),
              [OM_F.AL_JC]:m.jcId?[m.jcId]:[],
              [OM_F.AL_TICKET]:[m.tkt.ticketId],
              [OM_F.AL_TYPE]:'System',
            });
          }catch(e){ ticketProblems.push('the entry for that change: '+e.message); }
        }
      }
    } else if(!modalTicketId && rec && rec.id){
      const r=await omRaiseTicketForVisit(rec,m,startISO);
      if(r.ok){
        raisedRef=r.ref;
        if(r.logError) ticketProblems.push('its activity entry: '+r.logError);
        if(r.formError) ticketProblems.push('its ticket form: '+r.formError);
      }else{
        ticketProblems.push('the ticket for it: '+r.error);
      }
      omTktData=[];
    }

    if(modalTicketId && !editingId){
      const problems=ticketProblems;
      const saved=[];
      for(const line of modalSpares){
        try{
          await spareCreate({
            [TKS.ticket]:[modalTicketId], [TKS.visit]:[rec.id],
            [TKS.code]:line.code, [TKS.desc]:line.desc, [TKS.unit]:line.unit,
            [TKS.srcId]:line.id, [TKS.qtyReq]:line.qty, [TKS.status]:'Requested',
          });
          saved.push(line);
        }catch(e){ problems.push(line.code+': '+e.message); }
      }
      // Parts asked for before a date existed now belong to this trip.
      let adopted=0;
      try{
        const loose=(await spareAll()).filter(sp=>
          [].concat(sp.fields[TKS.ticket]||[]).includes(modalTicketId)
          && !([].concat(sp.fields[TKS.visit]||[]).length));
        for(const sp of loose){
          await TX.api({ op:'update', base: SCHED_BASE, table:'tickets', sub:'spares',
            recordId:sp.id, fields:{ [TKS.visit]:[rec.id] } });
          adopted++;
        }
      }catch(e){ problems.push('attaching the spares already requested: '+e.message); }

      // The status a person chose is not overwritten by a side effect. Booking a visit moves
      // a ticket on only from a state that means "nothing is booked, or a booking is being
      // changed"; from anywhere else the ticket is left where somebody deliberately put it.
      try{
        const tkt=omTktData.find(r=>r.id===modalTicketId) || await tktGet(modalTicketId);
        const cur=tkt?(omFstr(tkt.fields,TK.status)||'New'):null;
        if(tkt && ['New','Assigned','In Progress','Second Visit Required',
                   'Visit Scheduled','Second Visit Scheduled'].includes(cur)){
          // Visit Scheduled says what happened. Second Visit Scheduled is kept for the one
          // case where it is literally true: the ticket was sitting at Second Visit Required
          // and this is that second visit.
          //
          // A ticket that already says a visit is booked stays where it is. Re-booking must
          // not quietly turn Second Visit Scheduled into Visit Scheduled, which would lose the
          // fact that it is the second -- omMoveTicket treats no change as no change.
          const booked=['Visit Scheduled','Second Visit Scheduled'].includes(cur);
          const next=(saved.length||adopted) ? 'Awaiting Spares'
            : booked ? cur
            : cur==='Second Visit Required' ? 'Second Visit Scheduled'
            : 'Visit Scheduled';
          const why='a visit was booked'+((saved.length||adopted)?' and parts are on order':'');
          const r=await omMoveTicket(tkt,next,why);
          if(r.logError) problems.push('the status entry: '+r.logError);
        }
      }catch(e){ problems.push('the ticket status: '+e.message); }
      if(saved.length){
        try{
          await omPost(OM_T.ACT,{
            [OM_F.AL_NOTE]:'Spares requested for the visit on '+fmtDateTime(startISO)+':\n'
              +saved.map(l=>l.qty+' \u00d7 '+l.code+(l.desc?' ('+l.desc+')':'')).join('\n'),
            [OM_F.AL_JC]:[m.jcId],
            [OM_F.AL_TICKET]:[modalTicketId],
            [OM_F.AL_TYPE]:'Spares Requested',
          });
        }catch(e){ problems.push('the spares activity entry: '+e.message); }
      }
      omTktData=[];                       // the list and detail re-read
    }
    closeModal();
    // ONE toast, and the bad news wins. This used to raise the problem and then immediately
    // overwrite it with "Visit scheduled — syncing…", so a part that failed to save was
    // reported to nobody: the visit went in the diary and the spare was never ordered.
    if(ticketProblems.length){
      toast('Visit saved, but these did not: '+ticketProblems.join('; '),'bad');
    } else if(raisedRef){
      toast('Visit scheduled as '+raisedRef+' — syncing…','ok');
    } else if(editedRef){
      toast('Visit saved; the ticket’s '+editedRef+' updated — syncing…','ok');
    } else {
      toast(editingId?"Visit updated — syncing…":"Visit scheduled — syncing…","ok");
    }
    // Reload from Airtable so calendar reflects true state for all users
    loadAll(true).then(refreshAllViews)
      .catch(()=>refreshAllViews()); // fallback: use local data if reload fails
  }catch(err){ toast("Save failed: "+err.message,"bad"); btn.disabled=false; btn.textContent="Save Visit"; }
}

async function cancelVisit(id){
  if(!confirm("Mark this visit as Cancelled? (record is kept, not deleted)")) return;
  try{
    const v=normVisit(DATA.visits.find(r=>r.id===id));
    const rec=await atUpdate(T.visits,id,{[F.status]:"Cancelled"},true);
    const idx=DATA.visits.findIndex(r=>r.id===id); if(idx>=0) DATA.visits[idx]=rec;
    await logActivity(v.jcIds[0],"Visit Cancelled",`Site visit cancelled (${v.subject||jcRef(v.jcIds[0])}) — was ${fmtDateTime(v.start)}`);
    closeModal(); toast("Visit cancelled — syncing…","ok");
    loadAll(true).then(refreshAllViews).catch(()=>refreshAllViews());
  }catch(err){ toast("Failed: "+err.message,"bad"); }
}

async function rescheduleToDate(id, newDateKey){
  const v=normVisit(DATA.visits.find(r=>r.id===id));
  if(!v.start) return;
  const oldStart=utcToSast(v.start), oldEnd=v.end?utcToSast(v.end):new Date(oldStart.getTime()+3600000);
  const durMin=(oldEnd-oldStart)/60000;
  const [y,mo,da]=newDateKey.split("-").map(Number);
  const newStartLocal=`${newDateKey}T${String(oldStart.getUTCHours()).padStart(2,"0")}:${String(oldStart.getUTCMinutes()).padStart(2,"0")}`;
  const newStartISO=sastFieldsToUtcISO(newStartLocal);
  const newEndISO=new Date(new Date(newStartISO).getTime()+durMin*60000).toISOString();
  try{
    const rec=await atUpdate(T.visits,id,{[F.start]:newStartISO,[F.end]:newEndISO,[F.status]:"Rescheduled"},true);
    const idx=DATA.visits.findIndex(r=>r.id===id); if(idx>=0) DATA.visits[idx]=rec;
    await logActivity(v.jcIds[0],"Visit Rescheduled",`Site visit moved from ${fmtDateTime(v.start)} to ${fmtDateTime(newStartISO)} (drag-drop)`);
    toast("Visit rescheduled — syncing…","ok");
    loadAll(true).then(refreshAllViews).catch(()=>refreshAllViews());
  }catch(err){ toast("Reschedule failed: "+err.message,"bad"); }
}

async function logActivity(jcId, actionType, text){
  if(!jcId) return;
  try{
    await atCreate(T.activity,{ [AL.update]:text, [AL.jobcard]:[jcId], [AL.actionType]:actionType }, true);
  }catch(err){ console.warn("Activity log write failed:",err.message); toast("Visit saved, but Activity Log write failed: "+err.message,"bad"); }
}

// ============================================================
//  DETAIL POPOVER
// ============================================================
function openDetail(id){
  const v=normVisit(DATA.visits.find(r=>r.id===id));
  const jc=v.jcIds[0];
  const wrap=document.createElement("div");
  wrap.className="modal-bg"; wrap.id="modalBg";
  wrap.innerHTML=`<div class="modal">
    <div class="mh"><div class="ic" style="background:${TYPE_COLOR[v.type]||'#9aa3ad'}">📍</div>
      <h2>${esc(v.subject||"Site Visit")}</h2><button class="x" id="dClose">×</button></div>
    <div class="mbody" style="gap:0">
      <div class="detail-row"><div class="k">Visit ID</div><div class="v">${esc(v.visitId)}</div></div>
      <div class="detail-row"><div class="k">Job Card</div><div class="v">${esc(jcLabel(jc))}</div></div>
      <div class="detail-row"><div class="k">Client</div><div class="v">${esc(jcClient(jc)||"—")}</div></div>
      <div class="detail-row"><div class="k">Owner category</div><div class="v">${jcOwner(jc)?`<span class="chip" style="background:#f0a500;color:#0a0a0b">${esc(jcOwner(jc))}</span>`:"—"}</div></div>
      <div class="detail-row"><div class="k">Site</div><div class="v">${esc(jcSite(jc)||"—")}</div></div>
      <div class="detail-row"><div class="k">When</div><div class="v">${fmtDateTime(v.start)} → ${v.end?fmtTime(v.end):"?"} <span style="color:var(--muted)">(${v.end?Math.round((new Date(v.end)-new Date(v.start))/60000):0} min)</span></div></div>
      <div class="detail-row"><div class="k">Technician</div><div class="v">${esc(v.techNames.join(", ")||"—")}</div></div>
      <div class="detail-row"><div class="k">Attendees</div><div class="v">${esc(v.attIds.map(i=>peopleById[i]||"?").join(", ")||"—")}</div></div>
      <div class="detail-row"><div class="k">Type</div><div class="v"><span class="chip" style="background:${TYPE_COLOR[v.type]||'#9aa3ad'}">${esc(v.type||"—")}</span></div></div>
      <div class="detail-row"><div class="k">Status</div><div class="v"><span class="chip" style="background:${STATUS_COLOR[v.status]||'#9aa3ad'}">${esc(v.status||"—")}</span></div></div>
      <div class="detail-row"><div class="k">Priority</div><div class="v">${esc(v.priority||"—")}</div></div>
      ${v.notes?`<div class="detail-row"><div class="k">Notes</div><div class="v">${esc(v.notes)}</div></div>`:""}
    </div>
    <div class="mfoot">
      <button class="btn ghost sm" id="dComplete">✓ Mark Completed</button>
      <div class="grow"></div>
      <button class="btn ghost" id="dCloseB">Close</button>
      <button class="btn" id="dEdit">Edit</button>
    </div>
  </div>`;
  overlayHost().appendChild(wrap);
  wrap.querySelector("#dClose").onclick=closeModal;
  wrap.querySelector("#dCloseB").onclick=closeModal;
  wrap.addEventListener("click",e=>{ if(e.target===wrap) closeModal(); });
  wrap.querySelector("#dEdit").onclick=()=>{ closeModal(); openVisitModal(id); };
  wrap.querySelector("#dComplete").onclick=async()=>{
    try{
      const rec=await atUpdate(T.visits,id,{[F.status]:"Completed"},true);
      const idx=DATA.visits.findIndex(r=>r.id===id); if(idx>=0) DATA.visits[idx]=rec;
      await logActivity(v.jcIds[0],"Visit Completed",`Site visit completed by ${v.techNames.join(", ")||"technician"} (${v.subject||jcRef(v.jcIds[0])})`);
      closeModal(); toast("Marked completed — syncing…","ok");
      loadAll(true).then(refreshAllViews).catch(()=>render());
    }catch(err){ toast("Failed: "+err.message,"bad"); }
  };
}

// ============================================================
//  DASHBOARD
// ============================================================
function renderDashboard(){
  const vis=DATA.visits.map(normVisit).filter(v=>v.start);
  const todayKey=dateToKey(new Date());
  const now=new Date();
  const wkStart=startOfWeek(now), wkEnd=new Date(wkStart); wkEnd.setDate(wkStart.getDate()+7);

  const today=vis.filter(v=>dayKey(v.start)===todayKey);
  const week=vis.filter(v=>{ const d=new Date(v.start); return d>=wkStart && d<wkEnd; });
  const activeNow=vis.filter(v=>ACTIVE_STATUSES.includes(v.status));
  const completedWk=week.filter(v=>v.status==="Completed");
  const emergWk=week.filter(v=>v.type==="Emergency Callout");

  // per-technician (this week)
  const perTech={};
  week.forEach(v=>{
    v.techIds.forEach(tid=>{
      const n=peopleById[tid]||"Unassigned";
      perTech[n]=perTech[n]||{visits:0,minutes:0,emerg:0};
      perTech[n].visits++;
      if(v.end) perTech[n].minutes+=(new Date(v.end)-new Date(v.start))/60000;
      if(v.type==="Emergency Callout") perTech[n].emerg++;
    });
  });
  const techRows=Object.entries(perTech).sort((a,b)=>b[1].visits-a[1].visits);
  const maxV=Math.max(1,...techRows.map(r=>r[1].visits));

  // upcoming list (next 7)
  const upcoming=vis.filter(v=>new Date(v.start)>=new Date(Date.now()-3600000) && ACTIVE_STATUSES.includes(v.status))
    .sort((a,b)=>new Date(a.start)-new Date(b.start)).slice(0,8);

  // type breakdown this week
  const typeCount={}; week.forEach(v=>{ typeCount[v.type]=(typeCount[v.type]||0)+1; });

  // filter option lists (across all visits)
  const allTechs=[...new Set(vis.flatMap(v=>v.techNames))].filter(Boolean).sort();
  const allStatuses=[...new Set(vis.map(v=>v.status))].filter(Boolean).sort();
  const allTypes=[...new Set(vis.map(v=>v.type))].filter(Boolean).sort();
  const _selSty='background:var(--card);border:1px solid var(--line2);color:var(--text);padding:8px 10px;border-radius:8px;font-size:12px;';
  const techOpts=`<option value="">All technicians</option>`+allTechs.map(t=>`<option>${esc(t)}</option>`).join("");
  const statusOpts=`<option value="">All statuses</option>`+allStatuses.map(t=>`<option>${esc(t)}</option>`).join("");
  const typeOpts=`<option value="">All types</option>`+allTypes.map(t=>`<option>${esc(t)}</option>`).join("");
  const allOwners=[...new Set(vis.map(v=>jcOwner(v.jcIds[0])))].filter(Boolean).sort();
  const ownerOpts=`<option value="">All owner categories</option>`+allOwners.map(t=>`<option>${esc(t)}</option>`).join("");

  let h=`
  <div class="grid-cards">
    <div class="kcard accent"><div class="label">Visits Today</div><div class="val">${today.length}</div><div class="sub">${todayKey.split("-").reverse().join("/")}</div></div>
    <div class="kcard"><div class="label">Active Now</div><div class="val">${activeNow.length}</div><div class="sub">Scheduled · Confirmed · In Progress</div></div>
    <div class="kcard"><div class="label">Completed (wk)</div><div class="val">${completedWk.length}</div><div class="sub">of ${week.length} this week</div></div>
    <div class="kcard ${emergWk.length?'bad':''}"><div class="label">Emergency (wk)</div><div class="val">${emergWk.length}</div><div class="sub">callouts this week</div></div>
  </div>

  <div class="panel">
    <h3><span class="bar"></span>Technician Workload — This Week</h3>
    <div class="twrap"><table>
      <thead><tr><th>Technician</th><th style="width:40%">Visits</th><th>Hours Scheduled</th><th>Emergency</th></tr></thead>
      <tbody>
      ${techRows.length?techRows.map(([n,d])=>`<tr>
        <td>${esc(n)}</td>
        <td><div class="barcell"><div class="bar-track"><div class="bar-fill" style="width:${(d.visits/maxV*100).toFixed(0)}%"></div></div><b>${d.visits}</b></div></td>
        <td>${(d.minutes/60).toFixed(1)} h</td>
        <td>${d.emerg?`<span class="chip" style="background:var(--bad);color:#fff">${d.emerg}</span>`:"—"}</td>
      </tr>`).join(""):`<tr><td colspan="4" style="color:var(--muted)">No visits scheduled this week.</td></tr>`}
      </tbody>
    </table></div>
  </div>

  <div class="panel">
    <h3><span class="bar"></span><span id="dashVisitsTitle">Upcoming Visits</span></h3>
    <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
      <input id="dashSearch" type="text" placeholder="Search JC, client, subject, technician…" data-on="input" data-act="dashApply" style="flex:1;min-width:200px;${_selSty}">
      <select id="dashTech" data-on="change" data-act="dashApply" style="${_selSty}">${techOpts}</select>
      <select id="dashStatus" data-on="change" data-act="dashApply" style="${_selSty}">${statusOpts}</select>
      <select id="dashType" data-on="change" data-act="dashApply" style="${_selSty}">${typeOpts}</select>
      <select id="dashOwner" data-on="change" data-act="dashApply" style="${_selSty}">${ownerOpts}</select>
      <button data-act="dashClear" style="background:transparent;border:1px solid var(--line2);color:var(--muted2);padding:8px 12px;border-radius:8px;font-size:12px;cursor:pointer;">Clear</button>
    </div>
    <div class="twrap"><table>
      <thead><tr><th>When</th><th>JC</th><th>Client</th><th>Owner</th><th>Subject</th><th>Technician</th><th>Type</th><th>Status</th></tr></thead>
      <tbody id="dashVisitsBody"></tbody>
    </table></div>
  </div>

  <div class="panel">
    <h3><span class="bar"></span>Visit Type Mix — This Week</h3>
    <div class="legend">
      ${Object.entries(typeCount).length?Object.entries(typeCount).map(([t,c])=>`<span><i style="background:${TYPE_COLOR[t]||'#9aa3ad'}"></i>${esc(t)} · <b>${c}</b></span>`).join(""):`<span style="color:var(--muted)">No data</span>`}
    </div>
  </div>`;
  el.dashHost.innerHTML=h;
  document.getElementById('dashSearch').value=dashFilter.q;
  document.getElementById('dashTech').value=dashFilter.tech;
  document.getElementById('dashStatus').value=dashFilter.status;
  document.getElementById('dashType').value=dashFilter.type;
  document.getElementById('dashOwner').value=dashFilter.owner;
  renderDashVisits();
}

// Workload dashboard search/filter (filters the visits list; KPIs stay weekly aggregates)
let dashFilter={q:'',tech:'',status:'',type:'',owner:''};
function renderDashVisits(){
  const body=document.getElementById('dashVisitsBody'); if(!body)return;
  const titleEl=document.getElementById('dashVisitsTitle');
  const vis=DATA.visits.map(normVisit).filter(v=>v.start);
  const f=dashFilter, active=f.q||f.tech||f.status||f.type||f.owner;
  let list;
  if(active){
    const q=(f.q||'').toLowerCase();
    list=vis.filter(v=>{
      if(f.tech && !v.techNames.includes(f.tech)) return false;
      if(f.status && v.status!==f.status) return false;
      if(f.type && v.type!==f.type) return false;
      if(f.owner && jcOwner(v.jcIds[0])!==f.owner) return false;
      if(q){ const hay=(v.subject+' '+jcRef(v.jcIds[0])+' '+jcClient(v.jcIds[0])+' '+jcOwner(v.jcIds[0])+' '+v.techNames.join(' ')).toLowerCase(); if(!hay.includes(q)) return false; }
      return true;
    }).sort((a,b)=>new Date(a.start)-new Date(b.start));
    if(titleEl) titleEl.textContent=`Results (${list.length})`;
  }else{
    list=vis.filter(v=>new Date(v.start)>=new Date(Date.now()-3600000) && ACTIVE_STATUSES.includes(v.status))
      .sort((a,b)=>new Date(a.start)-new Date(b.start)).slice(0,8);
    if(titleEl) titleEl.textContent='Upcoming Visits';
  }
  body.innerHTML=list.length?list.map(v=>`<tr style="cursor:pointer" data-act="openDetail" data-a1="${v.id}">
    <td style="white-space:nowrap">${fmtDateTime(v.start)}</td>
    <td>${esc(jcRef(v.jcIds[0]))}</td>
    <td>${esc(jcClient(v.jcIds[0])||"—")}</td>
    <td>${jcOwner(v.jcIds[0])?`<span class="chip" style="background:#f0a500;color:#0a0a0b">${esc(jcOwner(v.jcIds[0]))}</span>`:"—"}</td>
    <td>${esc(v.subject)}</td>
    <td>${esc(v.techNames.join(", ")||"—")}</td>
    <td><span class="chip" style="background:${TYPE_COLOR[v.type]||'#9aa3ad'}">${esc(v.type||"—")}</span></td>
    <td><span class="chip" style="background:${STATUS_COLOR[v.status]||'#9aa3ad'}">${esc(v.status||"—")}</span></td>
  </tr>`).join(""):`<tr><td colspan="8" style="color:var(--muted)">${active?'No matching visits.':'Nothing upcoming.'}</td></tr>`;
}
function dashApply(){
  dashFilter={
    q:(document.getElementById('dashSearch')||{}).value||'',
    tech:(document.getElementById('dashTech')||{}).value||'',
    status:(document.getElementById('dashStatus')||{}).value||'',
    type:(document.getElementById('dashType')||{}).value||'',
    owner:(document.getElementById('dashOwner')||{}).value||'',
  };
  renderDashVisits();
}
function dashClear(){
  dashFilter={q:'',tech:'',status:'',type:'',owner:''};
  const s=document.getElementById('dashSearch'); if(s)s.value='';
  ['dashTech','dashStatus','dashType','dashOwner'].forEach(id=>{const e=document.getElementById(id);if(e)e.value='';});
  renderDashVisits();
}

// ============================================================
//  FILTERS / TABS / NAV
// ============================================================
function refreshFilters(){
  const techSel=el.filterTech, cur=techSel.value;
  techSel.innerHTML=`<option value="">All technicians</option>`+DATA.people.map(r=>`<option value="${r.id}">${esc(r.fields[P.name]||"")}</option>`).join("");
  techSel.value=cur;
  if(!el.filterStatus.dataset.init){
    el.filterStatus.innerHTML=`<option value="">All statuses</option>`+STATUSES.map(s=>`<option>${s}</option>`).join("");
    el.filterStatus.dataset.init="1";
  }
}
function switchTab(tab){
  el.app.querySelectorAll("nav.tabs button").forEach(b=>b.classList.toggle("active",b.dataset.tab===tab));
  el.viewCal.classList.toggle("hidden",tab!=="calendar");
  el.viewDash.classList.toggle("hidden",tab!=="dashboard");
  document.getElementById("view-omtickets").classList.toggle("hidden",tab!=="omtickets");
  el.app.querySelector("main").classList.toggle("om-mode",tab==="omtickets");
  if(tab==="dashboard") renderDashboard();
  if(tab==="omtickets"){ if(!omLoaded){ omLoaded=true; omLoadAll(); } else omGoView(omCurrentView); }
  omSyncPrintBtn();
}
function shiftCursor(dir){
  if(curView==="month") cursor.setMonth(cursor.getMonth()+dir);
  else if(curView==="week") cursor.setDate(cursor.getDate()+7*dir);
  else cursor.setDate(cursor.getDate()+dir);
  render();
}

// ============================================================
//  UTIL
// ============================================================
function esc(s){ return String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c])); }
let toastTimer;
function toast(msg,kind){ const t=el.toast; t.textContent=msg; t.className=""; if(kind)t.classList.add(kind); t.classList.add("show"); clearTimeout(toastTimer); toastTimer=setTimeout(()=>t.classList.remove("show"),4200); }
function setConn(txt,ok){ el.connTxt.textContent=txt; el.connPulse.classList.toggle("bad",!ok); }

// ============================================================
//  BOOT
// ============================================================
function wireScheduler(){
  // The PAT-gate elements this map used to hold (gate, patInput, connectBtn, rememberToggle,
  // gateErr, disconnectBtn) are gone with the token gate itself. Nothing ever read them, so
  // they resolved to null harmlessly — but they described a screen that no longer exists.
  //
  // `app` and `toast` are #schedApp / #schedToast, not #app / #toast: this markup shares a
  // page with the login shell, and those two ids were too generic to keep. Reading the old
  // names gave null, and el.app.querySelectorAll() then threw on every load.
  el={
    app:document.getElementById("schedApp"),
    connPulse:document.getElementById("connPulse"), connTxt:document.getElementById("connTxt"),
    periodLabel:document.getElementById("periodLabel"), calHost:document.getElementById("calHost"),
    dashHost:document.getElementById("dashHost"),
    filterTech:document.getElementById("filterTech"), filterStatus:document.getElementById("filterStatus"), filterOwner:document.getElementById("filterOwner"),
    filterSearch:document.getElementById("filterSearch"),
    viewCal:document.getElementById("view-calendar"), viewDash:document.getElementById("view-dashboard"),
    toast:document.getElementById("schedToast")
  };

  // toolbar
  document.getElementById("prevBtn").onclick=()=>shiftCursor(-1);
  document.getElementById("nextBtn").onclick=()=>shiftCursor(1);
  document.getElementById("todayBtn").onclick=()=>{ cursor=new Date(); render(); };
  document.getElementById("viewSeg").querySelectorAll("button").forEach(b=>{
    b.onclick=()=>{ curView=b.dataset.v; document.getElementById("viewSeg").querySelectorAll("button").forEach(x=>x.classList.toggle("active",x===b)); render(); };
  });
  el.filterTech.onchange=render; el.filterStatus.onchange=render; if(el.filterOwner) el.filterOwner.onchange=render;
  el.filterSearch.oninput=()=>{ render(); };
  el.app.querySelectorAll("nav.tabs button").forEach(b=>b.onclick=()=>switchTab(b.dataset.tab));
  document.getElementById("newVisitTop").onclick=()=>openVisitModal(null,{});
  document.getElementById("refreshBtn").onclick=doRefresh;
}

// ═══════════════════════════════════════════════════════════
// O&M TICKETS MODULE — embedded in scheduler shell
// Shares the session with the parent app. Prefixed with om_ to avoid collisions.
// ═══════════════════════════════════════════════════════════

const OM_T = {
  JC:  'tbl2wqnfM0eDa8M7P',
  ACT: 'tblWSJlbiGWlZ6yGL',
  CLI: 'tblljzSDboKGUJAXg',
  COST:'tblLZ7zJFusjwUkbU',
  PPL: 'People',
};
const OM_F = {
  JC_REF:'fld0epAfApDO5Cxyv', JC_TITLE:'fldaNMYaVBdw4rxho', JC_STAT:'fldNoL4FzEHcT027I', JC_OWNER:'fldzwUxqqTvMDwDak',
  JC_PRI:'fldliJYCbS5nrRT6R', JC_PROG:'fldOYTsZ9k0QaKsGg', JC_DUE:'fldahcH4NfVwKVqrd',
  JC_ISS:'fldA3dPpZqlWVot44', JC_RESP:'fld8S3uhtvvf065Wk', JC_OVER:'fldNMeufuo0dWXDDA',
  JC_DAYS:'fldqgGWaRmVomc09K', JC_CLI:'fldd22cBqRMjzsPet', JC_CLINAME:'fldsgE29yrzxXwn4d', JC_SITE:'fldUhpNu8fh16J0Gb',
  JC_TYPE:'fldoXa4TkBVTk13NB', JC_ACTLOG:'fldv0d0Y43jpuiboU',
  AL_NOTE:'fldcciRgQcM8gPwBR', AL_JC:'fldq3dlkkE6lRd9za', AL_TYPE:'fld3Im7LzAcn6ckQe',
  AL_TICKET:'fldReqf27Knw3N1nk',
  CL_NAME:'fldKeSstygWbQ07lm', CL_CONT:'fldRrqkPKFiwDg1yj', CL_EMAIL:'fldZ6AYZk0Jfd1QUu', CL_SITE:'fldIy8T4aETIDOtHm',
  // Status, health and linked-record fields surfaced on the job card sheet. A role that
  // cannot read one of these never receives it — the proxy strips it — so every renderer
  // below treats an absent value as 'do not draw the row' rather than as empty.
  JC_HOLD:'fldRNEUnCkXE1ilIe',   JC_COMPL:'flduo4vkvUSLkBiqv', JC_HEALTH:'fldvHA23p2K2U8e3m',
  JC_SLA:'fldTiIBJqA2YcfZzR',    JC_START:'fldg6e3e8cBU0KHMq',  JC_DONE:'fld5C8sACx5iWoEJl',
  JC_DOCS:'fldyAexoO4YZVBWPl',   JC_COST:'fldO7Uk0MU2gIkNnB',   JC_SIGN:'fldUHKaatAu0fQld5',
  // Gauteng / Eastern Cape: which half of the ticket list a job card's tickets print in.
  // Created on 28 Oct 2026, after RES was copied from O&M, so its id is NOT the same in both
  // bases -- the one place in this file where the base picks the id.
  JC_REGION: SCHED_BASE==='RES' ? 'fldPcMZat4vCEG9kF' : 'fldGDedjC3ShTdunz',
  // The client's contract this job card is for (SUB-148), from the TAGEX Clients register --
  // text, because links cannot cross bases. Created 28 Oct 2026, so per base like JC_REGION.
  JC_CONTRACT: SCHED_BASE==='RES' ? 'fldurJcHRH6UH4OUW' : 'fldL3oHNNsMKzbtNt',
};
// Replaced by the Region field's own choices from Airtable once omLoadRegions has read them, so a
// region added there is offered here without a code change. These two only cover the first second.
let JC_REGIONS=['Gauteng','Eastern Cape'];
// Site Equipment, read and written by field NAME: the table predates RES but its Contract
// Number field does not, so names are the one spelling both bases share. Cached for a minute;
// null when it could not be read, which the screen says rather than showing an empty list.
let omEquip=[], omEquipAt=0;
async function omLoadEquip(force){
  if(!force&&omEquip&&Date.now()-omEquipAt<60000) return omEquip;
  try{ omEquip=(await TX.list(SCHED_BASE,'site_equipment',{pageSize:100})).records||[]; omEquipAt=Date.now(); }
  catch(e){ omEquip=null; }
  return omEquip;
}
// Replaced by the live Equipment Type choices, so "Dongle" is offered as soon as it is added
// in Airtable (the API cannot add a choice).
let EQUIP_TYPES=['Inverter','Battery','PV Module','Monitoring','DB','Meter','Mounting','Cabling','Other'];
async function omLoadEquipTypes(){
  try{
    const r=await TX.request('/api/jobcard-form',{ choices:'Equipment Type', base:SCHED_BASE });
    if(r&&Array.isArray(r.choices)&&r.choices.length) EQUIP_TYPES=r.choices;
  }catch(e){ /* keep the list above */ }
}
async function omLoadRegions(){
  try{
    const r=await TX.request('/api/jobcard-form',{ choices:'Region', base:SCHED_BASE });
    if(r&&Array.isArray(r.choices)&&r.choices.length) JC_REGIONS=r.choices;
  }catch(e){ /* keep the two above */ }
}
const OM_JC_FIELDS=[OM_F.JC_REF,OM_F.JC_TITLE,OM_F.JC_STAT,OM_F.JC_PRI,OM_F.JC_PROG,OM_F.JC_DUE,
  OM_F.JC_ISS,OM_F.JC_RESP,OM_F.JC_OVER,OM_F.JC_DAYS,OM_F.JC_CLI,OM_F.JC_CLINAME,OM_F.JC_SITE,OM_F.JC_TYPE,OM_F.JC_OWNER,OM_F.JC_ACTLOG,
  OM_F.JC_HOLD,OM_F.JC_COMPL,OM_F.JC_HEALTH,OM_F.JC_SLA,OM_F.JC_START,OM_F.JC_DONE,
  OM_F.JC_DOCS,OM_F.JC_COST,OM_F.JC_SIGN,OM_F.JC_REGION,OM_F.JC_CONTRACT];

// ── TICKETS ────────────────────────────────────────────────────────────────
//
// A ticket is one reported fault: the layer between a job card (the installation) and a site
// visit (one trip to it). One job card has many tickets; one ticket has many visits.
//
// ADDRESSED BY SUB-SYMBOL. Both tables sit under the single 'tickets' permission key that
// every role already carries, so there is no second place to grant access. The client still
// never names a tbl... id — 'tickets' + 'ticket'/'spares' is all it sends.
const TK = {
  ref:'fldbjeLNIHNPDF7kq', seq:'fldHw9KCazaDa1vv4', jc:'fldp7kgz6Dt9E9QUg', client:'fldBcFPZibnYFr3jk',
  channel:'fld6cRgibIeM3XNEo', channelDetail:'fld0Hi9Vz0xnDfzWE',
  reportedBy:'fldYNYydGzgSXYcIx', reportedAt:'fldy71i7KJKzKmM26',
  category:'fld6LEgRNYBCI6Y9U', subject:'fldeOJhKpW4SsoSFD', desc:'fld0Q7seNAGeBrEPb',
  asset:'fldgxoCSUUybNFczV', errCode:'fldgGw0Bg4I8kIyph',
  priority:'fldYfWPp2iFUWsXjF', status:'fldmYRxOOgzKwRMy2',
  visits:'fld8vQQgOFxSsv1yR', spares:'fldt4q3WAnxrV9jLX', activity:'fldHl7YtoVS0jnYQe',
  resolution:'fldhnFgGkhtQ6IsvG', closedAt:'fldeAsdC8J55Xy18Q', createdBy:'fld2DdtjAurZvtJT6',
  // Who is watching the system after the fix, and until when. Both are required to move a
  // ticket to Monitoring -- here and in api/_lib/guards.js.
  monBy:'fldq0yZPi0ywnkqvo', monEnds:'fldOv23s3OHXaeZOs',
  // Technicians may neither read nor write this, and Warehouse may not read it. The proxy
  // strips it either way; nothing below should render it without checking.
  costRecoverable:'fldto6cIG5jPuSzXI',
  // What the ticket has cost, typed in by hand. Denied to every role denied Cost Recoverable
  // (permissions.js COUPLED_DENIES). Like JC_REGION, created after RES was copied, so per base.
  cost: SCHED_BASE==='RES' ? 'fldLfRHuCEeUM9EnA' : 'fldYB7VustZxH0qMR',
  // The ticket's contract (SUB-148). Blank means "the job card's". Per base, like cost.
  contract: SCHED_BASE==='RES' ? 'flde4zb3fATF9Yhkr' : 'fldVh5h1cf35T2fkg',
};
const TKS = {
  lineId:'flddRW5MNZaDXATLw', ticket:'fldTNufFJIZd10lna', visit:'fldkd9aIylu0lRM6S',
  code:'fldmu2QbdHiDlXiSk', desc:'fld0tFJKj13BegCqF', unit:'fld6qXvekCu3D12DS',
  srcId:'fldUzuuhDJJJVu7Yg', qtyReq:'fldueqeUg4G4UZIUg', qtyIssued:'fldEPJRO7xMblgpmZ',
  status:'fldVKfpzjnkmhc2aU', notes:'fldRNOalW10kQeiqU',
};
// Monitoring sits between Resolved and Closed: the fix is in and is being watched before the
// ticket is closed. It is NOT open (it is not counted on the Tickets badge) and NOT terminal
// (its visits are left alone, and a spare asked for while watching puts it back to work).
const TICKET_STATUSES = ['New','Assigned','In Progress','Awaiting Spares','Awaiting Client',
  'Visit Scheduled','Second Visit Required','Second Visit Scheduled','Resolved','Monitoring',
  'Closed','Cancelled'];

const tktCreate = async (fields) => ((await TX.api({ op:'create', base: SCHED_BASE, table:'tickets', sub:'ticket',
  fields, params:{ returnFieldsByFieldId:true } })).records || [])[0];
const tktUpdate = async (id, fields) => ((await TX.api({ op:'update', base: SCHED_BASE, table:'tickets', sub:'ticket',
  recordId:id, fields, params:{ returnFieldsByFieldId:true } })).records || [])[0];
const tktAll = async () => (await TX.list(SCHED_BASE, 'tickets',
  { pageSize:100, returnFieldsByFieldId:true }, { sub:'ticket' })).records || [];
const spareCreate = async (fields) => ((await TX.api({ op:'create', base: SCHED_BASE, table:'tickets', sub:'spares',
  fields, params:{ returnFieldsByFieldId:true } })).records || [])[0];
const spareAll = async () => (await TX.list(SCHED_BASE, 'tickets',
  { pageSize:100, returnFieldsByFieldId:true }, { sub:'spares' })).records || [];

let omJcData=[], omCliData=[], omPplData=[], omTktData=[];
let omFilter='ALL', omSelJCId='', omPriVal='High', omChannel='';
// The ticket a New Job Card was opened from, so the job card is attached to it once created.
// Cleared whenever the New Job Card view is opened any other way.
let omNjcForTkt='';
let omTktFilter='OPEN', omTktSearchQ='', omTktDetailId=null;
// Parts staged on the ticket screen, not yet written. Same shape as the visit modal's list.
let omTktSpares=[];
let omCurrentView='dash', omPrevView='dash', omDetailId=null, omLoaded=false;

// ── Clients: the register ──
//
// Client lists read the one register (TAGEX Clients base) through /api/client-register, not this
// base's own Clients table (CLAUDE.md, "One client register"). Each entry carries its copies in
// this base: a job card or ticket links to one of those, never to the register, because links
// cannot cross bases. A client with no copy here yet has id '' and is offered as "reg:<id>"; one
// is made on the server when it is first used. If the register cannot be read the lists fall back
// to this base's Clients, as before, so nobody is stopped from working.

/** A client's value in a picker: its copy in this base, or "reg:<register id>" until it has one. */
const omCliVal=(c)=>c.id||('reg:'+c.regId);
const omCliByVal=(v)=>v?omCliData.find(c=>omCliVal(c)===v)||null:null;
/** The client a link in this base points at, by any of its copies. */
const omCliByLink=(id)=>id?omCliData.find(c=>c.mirrors.includes(id))||null:null;
const omCliName=(c)=>omFstr(c.fields,OM_F.CL_NAME)||'(unnamed)';

async function omLoadClients(base){
  base=base||SCHED_BASE;
  try{
    // Once more before falling back: a slow first read (cold start) is the usual failure, and the
    // fallback leaves every contract panel without its funder and warranty until a reload.
    const ask=()=>TX.request('/api/client-register',{op:'list',base});
    const r=await ask().catch(()=>ask());
    if(r&&Array.isArray(r.clients)) return r.clients.map(c=>({
      id:(c.mirrors||[])[0]||'', regId:c.id||'', mirrors:c.mirrors||[], status:c.status||'Active',
      contracts:c.contracts||[], contractDetails:c.contractDetails||[], unregistered:!!c.unregistered,
      // For the search (3 Nov 2026): Palladium code(s), billing address, phones, and the SUB / SOL
      // number, name and address of each site the role may see.
      palladium:c.palladium||'', address:c.address||'', phone:c.phone||'', mobile:c.mobile||'', siteInfo:c.siteInfo||[],
      plants:c.plants||[],
      fields:{[OM_F.CL_NAME]:c.name||'',[OM_F.CL_CONT]:c.contact||'',[OM_F.CL_EMAIL]:c.email||'',[OM_F.CL_SITE]:c.sites||''},
    }));
  }catch(e){ console.warn('Client register unavailable; reading this base\u2019s Clients instead.',e); }
  const rows=((await TX.list(base,'clients',{fields:[OM_F.CL_NAME,OM_F.CL_CONT,OM_F.CL_EMAIL],
    pageSize:100,returnFieldsByFieldId:true})).records)||[];
  return rows.map(r=>({id:r.id,regId:'',mirrors:[r.id],status:'Active',contracts:[],fallback:true,fields:r.fields}));
}

/**
 * The clients a picker offers. One with no copy in this base needs clients:create to be given
 * one, so a role without it is offered only clients it can link to now -- rather than a choice
 * that fails when the form is saved.
 */
function omPickableClis(list){
  const mayCopy=TX.can('clients','create');
  return (list||omCliData).filter(c=>c.status!=='Inactive'&&(c.id||mayCopy))
    .sort((a,b)=>omCliName(a).localeCompare(omCliName(b)));
}
/** Name, then contract numbers: the one-line form, for places that are not a picker. */
const omCliLabel=(c)=>omCliName(c)+(c.contracts&&c.contracts.length?' \u00b7 '+c.contracts.slice(0,4).join(', ')+(c.contracts.length>4?'\u2026':''):'');

/**
 * Every number a client is known by: its contracts, its Palladium code(s), its sites' SUB / SOL
 * numbers, and any written into its name ("SOL120 - Elmar"). Palladium writes a subscription as
 * TESUB-0001 where the contract says SUB-0001; both forms are kept, so either finds it.
 */
function omCliNums(c){
  const out=[].concat(c.contracts||[],String(c.palladium||'').split(/,\s*/),(c.siteInfo||[]).map(s=>s.number));
  for(const m of omCliName(c).matchAll(/\b(?:TE)?(?:SUB|SOL)[\s\-_]*\d+/gi)) out.push(m[0]);
  const all=out.map(s=>String(s||'').trim()).filter(Boolean);
  return [...new Set(all.concat(all.filter(s=>/^TESUB/i.test(s)).map(s=>s.slice(2))))];
}

/**
 * One picker option. The label is the name alone -- it is what the box shows once chosen. The
 * numbers, sites, addresses and contact details are hidden search terms (data-search, data-num),
 * so a client is found by any of them (Raymond, 3 Nov 2026); data-sub is the second line that
 * tells two clients of one name apart. Escaped: all of it is typed or imported data.
 */
function omCliOption(c){
  const f=c.fields, nums=omCliNums(c);
  const places=[f[OM_F.CL_SITE],c.address].concat((c.siteInfo||[]).flatMap(s=>[s.name,s.address])).filter(Boolean);
  const search=nums.concat(places,[f[OM_F.CL_CONT],f[OM_F.CL_EMAIL],c.phone,c.mobile]).filter(Boolean).join(' ');
  const shown=nums.filter(n=>!/^SUB/i.test(n)||!nums.some(m=>/^TESUB/i.test(m)&&m.slice(2)===n));
  const where=String(places[0]||'').split('\n')[0].trim();
  const sub=[shown.slice(0,3).join(', ')+(shown.length>3?'\u2026':''),where].filter(Boolean).join(' \u00b7 ');
  return '<option value="'+esc(omCliVal(c))+'" data-num="'+esc(nums.join(' '))+'" data-search="'+esc(search)+'"'
    +(sub?' data-sub="'+esc(sub)+'"':'')+'>'+esc(omCliName(c))+'</option>';
}

/** "+ New client" under a picker, for a role that may add clients; the server checks again. */
function omOfferNewCli(sel){
  if(TX.can('clients','create')) sel.setAttribute('data-create','client');
  else sel.removeAttribute('data-create');
}

/** This base's record for a picker value, making the copy first when there is none. */
async function omResolveCli(v,base,list){
  base=base||SCHED_BASE;
  const c=v?(list||omCliData).find(x=>omCliVal(x)===v)||null:null;
  if(!c) throw new Error('That client is no longer in the list. Reload and choose again.');
  if(c.id) return c.id;
  const r=await TX.request('/api/client-register',{op:'ensure',base,clientId:c.regId});
  c.id=r.mirrorId; c.mirrors=[r.mirrorId].concat(c.mirrors);
  return c.id;
}

// ── API: see the shim at the top of this file ──
async function omLoadAll(silent){
  if(!silent) omSetDot('loading');
  try{
    const[jcR,clR,ppR]=await Promise.all([
      omFetchAll(OM_T.JC,OM_JC_FIELDS,true),
      omLoadClients(),
      omFetchAll(OM_T.PPL,[]),
      omLoadRegions(),
      omLoadEquipTypes(),
    ]);
    omJcData=jcR; omCliData=clR; omPplData=ppR;
    omSetDot('live');
    document.getElementById('om-pill').textContent=`${jcR.length} JCs`;
    omUpdateBadge(); omRenderDash();
    // Cheap and silent: a role without ticket access simply gets no badge.
    omLoadTickets().then(omUpdateTktBadge).catch(()=>{});
    if(omCurrentView==='jc') omRenderList(omFilteredJCs());
    if(omCurrentView==='triage') omRenderTriage();
    omPopTktCliDropdown();
    omPopJCDropdown();
  }catch(e){ omSetDot('err'); toast(SCHED_LABEL+': '+e.message,'bad'); }
}

async function omRefresh(){
  omSetDot('loading');
  try{
    await omLoadAll(true);
    if(omCurrentView==='jc') omRenderList(omFilteredJCs());
    if(omCurrentView==='triage') omRenderTriage();
    toast(SCHED_LABEL+' data refreshed','ok');
  }catch(e){ toast(SCHED_LABEL+' refresh failed: '+e.message,'bad'); }
}

// ── Field helpers ──
function omFstr(f,id){const v=f[id];if(v==null)return'';if(typeof v==='string')return v;if(typeof v==='number')return String(v);if(v?.name)return v.name;if(Array.isArray(v)&&v[0]?.name)return v[0].name;return'';}
function omCli(f){
  const cn=f[OM_F.JC_CLINAME];
  if(cn){ if(Array.isArray(cn)){const j=cn.filter(Boolean).join(', ');if(j)return j;} else if(typeof cn==='string'&&cn.trim()) return cn; }
  const c=f[OM_F.JC_CLI];if(Array.isArray(c)&&c[0]?.name)return c[0].name;
  const s=f[OM_F.JC_SITE];if(Array.isArray(s)&&s[0]?.name)return s[0].name;
  return'—';
}
function omResp(f){return f[OM_F.JC_RESP]?.name||'—';}
function omOver(r){return(r.fields[OM_F.JC_OVER]||'').toUpperCase()==='OVERDUE';}
// A job card is live (open) until it is Completed, Closed or Cancelled. The Job Cards tab's badge
// and its "Live" chip both count by this one rule, so the tab opens onto the number it shows.
// "All Job Cards" is its own chip, finished ones included (Raymond, 27 Oct 2026).
const JC_FINISHED=['Completed','Closed','Cancelled'];
function omLive(r){return !JC_FINISHED.includes(omFstr(r.fields,OM_F.JC_STAT));}
function omStCls(s){return{New:'s-new','Under Review':'s-new','In Progress':'s-prog',Monitoring:'s-mon',Completed:'s-done',Closed:'s-closed',Cancelled:'s-closed'}[s]||'s-other';}
// ── job card sheet: extra field renderers ───────────────────────────────────
//
// A field the role may not read is ABSENT from the record, not empty — the proxy removes it
// before the browser sees it. So `undefined` means "not permitted" and the row is skipped
// entirely, while a permitted-but-blank value still draws, so a real gap stays visible and
// can be filled in. Drawing an empty row for a denied field would tell a technician that the
// field exists and happens to be empty, which is a different fact and not theirs to have.
function omRow(label, html){
  return html == null ? '' :
    `<div class="om-df"><label>${label}</label><div style="font-size:13px;">${html}</div></div>`;
}
function omOpt(f, id){
  if (!(id in f)) return null;
  return omFstr(f, id) || '<span style="color:var(--muted2)">—</span>';
}
function omLinkCount(f, id, noun){
  if (!(id in f)) return null;
  const n = Array.isArray(f[id]) ? f[id].length : (f[id] ? 1 : 0);
  if (!n) return '<span style="color:var(--muted2)">none</span>';
  return `<span style="font-family:monospace;font-size:12px;color:var(--accent)">${n}</span> ${noun}${n === 1 ? '' : 's'}`;
}
// Health and SLA are traffic lights in Airtable; show the colour, not only the word.
const OM_LIGHT = { Green:'#3ecf8e', Amber:'#f0c000', Yellow:'#f0c000', Orange:'#ff9f43', Red:'#ef5d5d' };
function omLight(f, id){
  if (!(id in f)) return null;
  const v = omFstr(f, id);
  if (!v) return '<span style="color:var(--muted2)">—</span>';
  const c = OM_LIGHT[v] || 'var(--muted)';
  return `<span style="display:inline-flex;align-items:center;gap:7px"><span style="width:9px;height:9px;border-radius:50%;background:${c};flex:none"></span>${v}</span>`;
}

function omPrCls(p){return{Critical:'p-crit',High:'p-high',Medium:'p-med',Low:'p-low'}[p]||'p-low';}
function omInits(n){if(!n||n==='—')return'?';const p=n.trim().split(' ');return p.length>=2?(p[0][0]+p[p.length-1][0]).toUpperCase():n.slice(0,2).toUpperCase();}
function omAgo(d){if(!d)return'—';const dy=Math.floor((new Date()-new Date(d))/86400000);if(dy<0)return`In ${Math.abs(dy)}d`;if(dy===0)return'Today';if(dy===1)return'Yesterday';return`${dy}d ago`;}

// ── Job Card card HTML ──
function omJcCard(rec){
  const f=rec.fields;
  const ref=omFstr(f,OM_F.JC_REF)||'—',ttl=omFstr(f,OM_F.JC_TITLE)||'Untitled';
  const stat=omFstr(f,OM_F.JC_STAT)||'—',pri=omFstr(f,OM_F.JC_PRI)||'Normal';
  const due=f[OM_F.JC_DUE]||'',prog=f[OM_F.JC_PROG],over=omOver(rec),days=f[OM_F.JC_DAYS];
  const cli=omCli(f),resp=omResp(f);
  const owner=omFstr(f,OM_F.JC_OWNER);
  return`<div class="om-jc" data-act="omOpenDetail" data-a1="${rec.id}">
    <div class="om-jcref">${ref}</div>
    <div class="om-jcttl">${ttl}</div>
    <div class="om-jcmeta">
      <span class="om-sb ${omStCls(stat)}">${stat}</span>
      <span class="om-pb ${omPrCls(pri)}">${pri}</span>
      ${owner?`<span class="om-own">${owner}</span>`:''}
      ${over?`<span class="om-ov">⚠ ${days!=null?Math.round(days)+'d overdue':'OVERDUE'}</span>`:''}
      ${TX.contract.chipHtml(omJcContract(rec),esc)}
    </div>
    <div class="om-jcfoot">
      <div style="display:flex;align-items:center;gap:4px;font-family:monospace;font-size:9px;color:var(--muted)">
        <div class="om-av">${omInits(resp)}</div>${resp}
      </div>
      <div style="text-align:right;font-family:monospace;font-size:9px;color:var(--muted2)">
        ${prog!=null?`<div>${prog}%</div>`:''}
        <div>${omAgo(due)}</div>
      </div>
    </div>
    <div class="om-jccli">🏢 ${cli}</div>
  </div>`;
}

// ── Dashboard ──
function omRenderDash(){
  if(!omJcData.length)return;
  const total=omJcData.length,inprog=omJcData.filter(r=>omFstr(r.fields,OM_F.JC_STAT)==='In Progress').length;
  const done=omJcData.filter(r=>['Completed','Closed'].includes(omFstr(r.fields,OM_F.JC_STAT))).length;
  const over=omJcData.filter(r=>omOver(r)).length;
  document.getElementById('om-s-total').textContent=total;
  document.getElementById('om-s-prog').textContent=inprog;
  document.getElementById('om-s-done').textContent=done;
  document.getElementById('om-s-over').textContent=over;
  document.getElementById('om-dash-status').innerHTML=`<div style="display:flex;align-items:center;gap:7px;font-family:monospace;font-size:9px;color:var(--muted);background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:6px 10px;margin-bottom:12px;"><span style="width:7px;height:7px;border-radius:50%;background:var(--ok);display:inline-block;"></span>${TX.esc(SCHED_LABEL)} live · ${total} job cards · ${omCliData.length} clients</div>`;
  const crits=omJcData.filter(r=>omOver(r)||omFstr(r.fields,OM_F.JC_PRI)==='Critical');
  document.getElementById('om-dash-crit').innerHTML=crits.length?crits.slice(0,5).map(omJcCard).join(''):'<div class="om-trie">✓ No critical issues</div>';
  const recent=[...omJcData].filter(r=>r.fields[OM_F.JC_ISS]).sort((a,b)=>new Date(b.fields[OM_F.JC_ISS])-new Date(a.fields[OM_F.JC_ISS])).slice(0,5);
  document.getElementById('om-dash-recent').innerHTML=recent.length?recent.map(omJcCard).join(''):'<div class="om-trie">No records</div>';
}

// ── JC List (status chip + owner category + search + sort) ──
let omOwnerFilter='ALL', omSortBy='ref', omSearchQ='';
function omApplyJCFilters(){
  let list=omJcData.slice();
  // OVERDUE and DONE are not statuses. Overdue is a flag that cuts across them, and the
  // Completed figure on the dashboard counts Completed and Closed together -- so the list has
  // to filter the way the figure was counted, or clicking 87 opens onto a different 87.
  // ALL is the "Live" chip: open job cards only. EVERY is "All Job Cards", finished included --
  // also what the dashboard's Total figure opens, since it counts them all.
  if(omFilter==='OVERDUE')   list=list.filter(r=>omOver(r));
  else if(omFilter==='DONE') list=list.filter(r=>['Completed','Closed'].includes(omFstr(r.fields,OM_F.JC_STAT)));
  else if(omFilter==='ALL')  list=list.filter(omLive);
  else if(omFilter!=='EVERY') list=list.filter(r=>omFstr(r.fields,OM_F.JC_STAT)===omFilter);
  if(omOwnerFilter!=='ALL') list=list.filter(r=>omFstr(r.fields,OM_F.JC_OWNER)===omOwnerFilter);
  if(omSearchQ){ const q=omSearchQ.toLowerCase(); list=list.filter(r=>
    omFstr(r.fields,OM_F.JC_REF).toLowerCase().includes(q)||
    omFstr(r.fields,OM_F.JC_TITLE).toLowerCase().includes(q)||
    omCli(r.fields).toLowerCase().includes(q)||
    omFstr(r.fields,OM_F.JC_STAT).toLowerCase().includes(q)||
    omFstr(r.fields,OM_F.JC_OWNER).toLowerCase().includes(q)); }
  const g=(r,fld)=>omFstr(r.fields,fld)||'';
  list.sort((a,b)=>{
    if(omSortBy==='owner'){ const c=g(a,OM_F.JC_OWNER).localeCompare(g(b,OM_F.JC_OWNER)); if(c)return c; return g(b,OM_F.JC_REF).localeCompare(g(a,OM_F.JC_REF)); }
    if(omSortBy==='status') return g(a,OM_F.JC_STAT).localeCompare(g(b,OM_F.JC_STAT))||g(b,OM_F.JC_REF).localeCompare(g(a,OM_F.JC_REF));
    if(omSortBy==='due'){ const da=a.fields[OM_F.JC_DUE]||'9999',db=b.fields[OM_F.JC_DUE]||'9999'; return String(da).localeCompare(String(db)); }
    return g(b,OM_F.JC_REF).localeCompare(g(a,OM_F.JC_REF)); // ref, newest first
  });
  omRenderList(list);
}
function omFilteredJCs(){return omJcData;} // retained for callers; render goes through omApplyJCFilters
function omRenderList(list){document.getElementById('om-jclist').innerHTML=list.length?list.map(omJcCard).join(''):'<div class="om-empty">No job cards found</div>';}
/**
 * Light the chips that together describe the filter in force.
 *
 * DONE is two of them: the dashboard's Completed figure counts Completed and Closed, and there
 * is no single chip for that pair. Showing both lit says which cards are on screen without
 * inventing a chip that duplicates two that already exist.
 */
function omSyncChips(){
  const want = omFilter==='DONE' ? ['Completed','Closed'] : [omFilter];
  document.querySelectorAll('#om-view-jc .om-chip').forEach(c=>{
    c.classList.toggle('on', want.indexOf(c.getAttribute('data-a2'))>=0);
  });
}

/**
 * Open the job card list on the set of cards a dashboard figure counted.
 *
 * The search box and the owner filter are cleared first. Either one still set would quietly
 * cut the list down, and 113 would open onto forty -- which reads as a wrong number rather
 * than as a filter nobody remembered leaving on.
 */
function omStatDrill(kind){
  omSearchQ=''; const box=document.getElementById('om-search'); if(box) box.value='';
  omOwnerFilter='ALL'; const own=document.getElementById('om-owner'); if(own) own.value='ALL';
  omFilter=kind;
  omSyncChips();
  omGoView('jc');
}

function omSetFilter(el,s){document.querySelectorAll('.om-chip').forEach(c=>c.classList.remove('on'));el.classList.add('on');omFilter=s;omApplyJCFilters();}
function omSetOwner(v){omOwnerFilter=v;omApplyJCFilters();}
function omSetSort(v){omSortBy=v;omApplyJCFilters();}
function omFilterJCs(q){omSearchQ=q;omApplyJCFilters();}

/**
 * The colour a ticket status wears, everywhere it appears.
 *
 * omStCls() is the JOB CARD map and does not know these words: it sent Assigned, Awaiting
 * Spares, Resolved and four more to the same generic blue, so the badge could not tell you
 * whether a ticket was waiting on parts or finished. These are the platform's existing
 * palette classes, chosen to mean something:
 *
 *   purple  a new one nobody has picked up      amber   somebody is on it
 *   orange  stuck, waiting on parts or a client green   done
 *   grey    closed or cancelled                 blue    a visit is the next step
 */
function omTktStCls(s){
  return {
    'New':'s-new',
    'Assigned':'s-prog', 'In Progress':'s-prog',
    'Awaiting Spares':'s-mon', 'Awaiting Client':'s-mon',
    'Visit Scheduled':'s-other',
    'Second Visit Required':'s-other', 'Second Visit Scheduled':'s-other',
    'Resolved':'s-done', 'Monitoring':'s-watch',
    'Closed':'s-closed', 'Cancelled':'s-closed',
  }[s] || 's-other';
}

// ── Tickets: list ──────────────────────────────────────────────────────────
//
// Read once and cached in omTktData, the same way job cards are. Emptying omTktData is how
// anything that changes a ticket asks for a re-read.
async function omLoadTickets(force){
  if(omTktData.length && !force) return omTktData;
  omTktData = await tktAll();
  // Newest first. A service desk reads top-down and the newest fault is the live one.
  omTktData.sort((a,b)=>String(b.fields[TK.ref]||'').localeCompare(String(a.fields[TK.ref]||'')));
  return omTktData;
}

const OM_TKT_OPEN = ['New','Assigned','In Progress','Awaiting Spares','Awaiting Client',
  'Visit Scheduled','Second Visit Required','Second Visit Scheduled'];

// ── Tickets: monitoring ────────────────────────────────────────────────────
//
// A ticket under Monitoring carries a flag wherever it is shown -- on its card, on its page and
// as a count beside Tickets -- so nobody forgets a system is still being watched. Once the end
// date has passed the flag turns red: monitoring is over, and the ticket wants closing or the
// date extending. The end date is a whole day, South African time: ending "2026-10-20" means
// it is still running on the 20th.
const omSaToday=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Johannesburg'});

/** {by, ends, ended} for a ticket under Monitoring; null for any other status. */
function omTktMon(rec){
  const f=rec.fields;
  if((omFstr(f,TK.status)||'New')!=='Monitoring') return null;
  const ends=String(f[TK.monEnds]||'').slice(0,10);
  return { by:omFstr(f,TK.monBy), ends, ended:!!ends && ends<omSaToday() };
}

function omTktMonFlag(rec){
  const m=omTktMon(rec); if(!m) return '';
  return m.ended
    ? `<span class="om-flag ended" title="Monitoring ended on ${esc(m.ends)}. Close the ticket, or extend the end date.">\ud83d\udc41 Monitoring ended ${esc(m.ends)} \u2014 close or extend</span>`
    : `<span class="om-flag mon" title="This ticket is still being monitored.">\ud83d\udc41 Monitoring until ${esc(m.ends||'?')}${m.by?' \u00b7 '+esc(m.by):''}</span>`;
}

/** A name somebody typed: two letters at least, so a stray key is not a person. */
const omMonName=(v)=>/[A-Za-z].*[A-Za-z]/.test(String(v||'').trim());

/** The job card a ticket hangs off, when the role can see it. */
function omTktJc(rec){
  const id=[].concat(rec.fields[TK.jc]||[])[0];
  return id?omJcData.find(r=>r.id===id):null;
}

/** Record ids out of a link cell, whether it came back as ids or as {id,name}. */
const omLinkIds=(v)=>[].concat(v||[]).map(x=>x&&typeof x==='object'?x.id:x).filter(Boolean);

/**
 * A ticket's client: its job card's when it has one, otherwise the client it was raised
 * against. A ticket need not have a job card -- one is made when somebody has to go to site --
 * so the ticket's own Client link is what names the client until then. '' when neither does.
 */
function omTktCli(rec){
  const jc=omTktJc(rec);
  const n=jc?omCli(jc.fields):'';
  if(n&&n!=='\u2014') return n;
  const c=omCliByLink(omLinkIds(rec.fields[TK.client])[0]);
  return c?omFstr(c.fields,OM_F.CL_NAME):'';
}

// ── The contract behind a ticket or job card (public/js/contract-panel.js) ──
// Funder, warranty start and what was installed decide how the team acts on a repair and its
// cost (Raymond, 28 Oct 2026), so every ticket and job card shows them.
function omJcClient(jc){ return jc?omCliByLink(omLinkIds(jc.fields[OM_F.JC_CLI])[0]):null; }
function omTktClient(rec){ return omJcClient(omTktJc(rec))||omCliByLink(omLinkIds(rec.fields[TK.client])[0]); }
/** null when the register could not be read: the panel then says unknown, never "no contract". */
function omConDetails(cli){ return cli&&!cli.fallback ? (cli.contractDetails||[]) : null; }
/** A ticket's own contract, else its job card's. */
function omTktContract(rec){
  const jc=omTktJc(rec);
  const num=omFstr(rec.fields,TK.contract)||(jc?omFstr(jc.fields,OM_F.JC_CONTRACT):'');
  return TX.contract.resolve(omConDetails(omTktClient(rec)),num);
}
function omJcContract(jc){ return TX.contract.resolve(omConDetails(omJcClient(jc)),omFstr(jc.fields,OM_F.JC_CONTRACT)); }
/**
 * The client a ticket or job card is for: who to call, where the system is, and its SolaX plants
 * (Raymond, 6 Nov 2026). Most subscription clients reached the register with no phone, email or
 * address, so a role that may edit clients fills the gap here; it is saved to the register
 * (/api/client-register update), and so reaches every app. A detail not recorded says so rather
 * than leaving a blank that reads as nothing to know.
 */
function omClientCard(cli,recId){
  if(!cli) return '';
  const f=cli.fields;
  const row=(k,v)=>'<div class="om-fact"><span>'+esc(k)+'</span>'
    +(v?'<b>'+esc(v)+'</b>':'<b class="om-miss">not recorded</b>')+'</div>';
  const phones=[cli.mobile,cli.phone].filter(Boolean).filter((v,i,a)=>a.indexOf(v)===i).join(' \u00b7 ');
  const plants=(cli.plants||[]).map(p=>'<div class="om-plant"><b>'+esc(p.name||'(unnamed plant)')+'</b>'
    +(p.type?' \u00b7 '+esc(p.type):'')+(p.contract?' \u00b7 '+esc(p.contract):'')
    +'<br>'+[p.user,p.location,p.installer].filter(Boolean).map(esc).join(' \u00b7 ')
    +(p.status?'<br><span class="om-hint">'+esc(p.status)+(p.imported?' on '+esc(p.imported):'')+' (SolaX, not live)</span>':'')+'</div>').join('');
  const may=TX.can('clients','edit')&&!!cli.regId;
  const inp=(k,label,v,type)=>'<label>'+esc(label)+'<input type="'+(type||'text')+'" id="om-ce-'+k+'-'+esc(recId)+'" value="'+esc(v||'')+'"></label>';
  return '<div class="om-fcard om-clicard" id="om-clicard-'+esc(recId)+'"><div class="om-fttl">Client</div><div class="om-facts">'
    +row('Name',omCliName(cli))+row('Contact person',f[OM_F.CL_CONT])+row('Contact number',phones)
    +row('Email',f[OM_F.CL_EMAIL])+row('Installation address',f[OM_F.CL_SITE]||cli.address)+'</div>'
    +(plants?'<div class="om-fttl" style="margin-top:10px">SolaX plants</div>'+plants
      :'<div class="om-hint" style="margin-top:6px">No SolaX plant recorded for this client.</div>')
    +(may?'<button class="btn ghost sm" data-act="omCliEditOpen" data-a1="'+esc(recId)+'" style="margin-top:8px">Edit contact details</button>'
      +'<div class="om-cliedit om-mongrid" id="om-cliedit-'+esc(recId)+'" hidden>'
      +inp('cont','Contact person',f[OM_F.CL_CONT])+inp('mob','Contact number',cli.mobile,'tel')
      +inp('email','Email',f[OM_F.CL_EMAIL],'email')+inp('site','Installation address',f[OM_F.CL_SITE])
      +'<div id="om-ce-msg-'+esc(recId)+'"></div>'
      +'<div><button class="btn sm" data-act="omCliEditSave" data-a1="'+esc(recId)+'" data-a2="'+esc(cli.regId)+'">Save</button> '
      +'<button class="btn ghost sm" data-act="omCliEditOpen" data-a1="'+esc(recId)+'">Cancel</button></div></div>':'')
    +'</div>';
}
function omCliEditOpen(recId){ const b=document.getElementById('om-cliedit-'+recId); if(b) b.hidden=!b.hidden; }
async function omCliEditSave(recId,regId){
  const v=(k)=>{const el=document.getElementById('om-ce-'+k+'-'+recId); return el?el.value.trim():'';};
  const msg=document.getElementById('om-ce-msg-'+recId);
  const cli=omCliData.find(c=>c.regId===regId); if(!cli) return;
  if(msg) msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Saving to the client register\u2026</div>';
  try{
    const r=await TX.request('/api/client-register',{op:'update',base:SCHED_BASE,clientId:regId,
      contact:v('cont'),mobile:v('mob'),email:v('email'),sites:v('site')});
    const c=r.client||{};
    cli.fields[OM_F.CL_CONT]=c.contact||''; cli.fields[OM_F.CL_EMAIL]=c.email||''; cli.fields[OM_F.CL_SITE]=c.sites||'';
    cli.mobile=c.mobile||'';
    const card=document.getElementById('om-clicard-'+recId);
    if(card) card.outerHTML=omClientCard(cli,recId);
    toast('Contact details saved to the client register','ok');
  }catch(e){
    if(msg) msg.innerHTML='<div class="om-err">\u2715 '+esc(TX.errorText(e))+'</div>';
  }
}

function omConPanel(kind,rec){
  const tkt=kind==='tkt';
  const cli=tkt?omTktClient(rec):omJcClient(rec);
  return omClientCard(cli,rec.id)+TX.contract.panelHtml({
    res: tkt?omTktContract(rec):omJcContract(rec), details: omConDetails(cli), esc,
    today: new Date().toISOString().slice(0,10),
    canEdit: tkt ? TX.can('tickets','edit')&&TX.canField('tickets','Contract Number','write')
                 : TX.can('job_cards','edit')&&TX.canField('job_cards','Contract Number','write'),
    act: tkt?'omTktSetContract':'omJcSetContract', recId: rec.id,
  })+omEquipSection(tkt?omTktContract(rec):omJcContract(rec));
}
function omEquipSection(res){
  if(!res||!res.contract) return '';
  const num=String(res.contract.number||'').trim().toUpperCase();
  return TX.contract.equipHtml({
    rows: omEquip===null?[]:omEquip.map(r=>r.fields||{})
      .filter(f=>String(f['Contract Number']||'').trim().toUpperCase()===num),
    readFail: omEquip===null, esc, today: new Date().toISOString().slice(0,10),
    canAdd: TX.can('site_equipment','create'), types: EQUIP_TYPES,
    act: 'omEqAdd', number: res.contract.number,
  });
}
/** Add one item to a contract's equipment, with its warranty expiry worked out by type. */
async function omEqAdd(number){
  const val=(id)=>{ const e=document.getElementById(id); return e?String(e.value||'').trim():''; };
  const type=val('om-eq-type'), serial=val('om-eq-serial');
  if(!serial){ toast('\u26a0 Enter the serial number','bad'); return; }
  let con=null, cli=null;
  for(const c of omCliData){ const d=(c.contractDetails||[]).find(x=>x.number===number); if(d){ con=d; cli=c; break; } }
  const qty=Number(val('om-eq-qty'))||1;
  const f={
    'Equipment ID': number+' / '+type+' / '+serial,
    'Equipment Type': type, 'Serial Number': serial, 'Quantity': qty,
    'Contract Number': number, 'Status': 'Active',
    'Created By (App)': (TX.me()&&TX.me().user&&TX.me().user.email)||'',
    'Created Date': new Date().toISOString(),
  };
  if(val('om-eq-make'))  f['Manufacturer']=val('om-eq-make');
  if(val('om-eq-model')) f['Model']=val('om-eq-model');
  if(cli) f['Site Name']=omCliName(cli);
  if(con&&con.firstInvoice){
    f['Installation Date']=String(con.firstInvoice).slice(0,10);
    f['Warranty Expiry']=TX.contract.equipExpiry(type,con.firstInvoice);
  }
  try{
    await TX.create(SCHED_BASE,'site_equipment',f);
    await omLoadEquip(true);
    toast('\u2713 '+type+' '+serial+' added to '+number,'ok');
    if(document.getElementById('om-view-tktdetail').classList.contains('active')) omOpenTicket(omTktDetailId);
    else if(omDetailId) omOpenDetail(omDetailId);
  }catch(e){ toast('\u2715 '+e.message,'bad'); }
}
/** Set a record's contract, and say so in the activity log of the job card (and ticket). */
async function omSetContract(kind,id,num){
  num=String(num||'').trim(); if(!num) return;
  const tkt=kind==='tkt';
  try{
    if(tkt){
      await tktUpdate(id,{[TK.contract]:num});
      // The cached ticket is updated in place, so the redraw shows the contract whatever the
      // write returned.
      const r=omTktData.find(x=>x.id===id); if(r) r.fields[TK.contract]=num;
    }else{
      await omPatch(OM_T.JC,id,{[OM_F.JC_CONTRACT]:num});
      const r=omJcData.find(x=>x.id===id); if(r) r.fields[OM_F.JC_CONTRACT]=num;
    }
    const rec=tkt?omTktData.find(r=>r.id===id):omJcData.find(r=>r.id===id);
    const jcId=tkt?([].concat((rec&&rec.fields[TK.jc])||[])[0]||''):id;
    const entry={[OM_F.AL_NOTE]:'Contract set to '+num,[OM_F.AL_TYPE]:'Comment'};
    if(jcId) entry[OM_F.AL_JC]=[jcId];
    if(tkt) entry[OM_F.AL_TICKET]=[id];
    try{ await omPost(OM_T.ACT,entry); }catch(e){ /* the contract is saved; the note is extra */ }
    toast('\u2713 Contract '+num,'ok');
    if(tkt) omOpenTicket(id); else omOpenDetail(id);
  }catch(e){ toast('\u2715 '+e.message,'bad'); }
}
const omTktSetContract=(id,num)=>omSetContract('tkt',id,num);
const omJcSetContract=(id,num)=>omSetContract('jc',id,num);

/** The New Ticket / New Job Card contract picker: the client's contracts, one preselected. */
function omFillContractSel(selId,cli,want){
  const sel=document.getElementById(selId); if(!sel) return;
  const list=omConDetails(cli)||[];
  const keep=want||sel.value;
  sel.innerHTML='<option value="">'+(cli?(list.length?'\u2014 Choose the contract \u2014':'No contract in the register'):'\u2014 Choose a client first \u2014')+'</option>'
    +list.map(d=>'<option value="'+esc(d.number)+'">'+esc(d.number)+(d.funder?' \u00b7 '+esc(d.funder):'')+(d.system?' \u00b7 '+esc(d.system):'')+'</option>').join('');
  sel.value=list.some(d=>d.number===keep)?keep:(list.length===1?list[0].number:'');
}

function omTktCard(rec){
  const f=rec.fields;
  const jc=omTktJc(rec);
  const st=omFstr(f,TK.status)||'New';
  const pri=omFstr(f,TK.priority)||'Normal';
  const chan=omFstr(f,TK.channel);
  return`<div class="om-jc" data-act="omOpenTicket" data-a1="${rec.id}">
    <div class="om-jcref">${esc(omFstr(f,TK.ref)||'\u2014')}</div>
    <div class="om-jcttl">${esc(omFstr(f,TK.subject)||'(no subject)')}</div>
    <div class="om-jcmeta">
      <span class="om-sb ${omTktStCls(st)}">${esc(st)}</span>
      <span class="om-pb ${omPrCls(pri)}">${esc(pri)}</span>
      ${chan?`<span class="om-own">${esc(chan)}</span>`:''}
      ${omTktMonFlag(rec)}
      ${TX.contract.chipHtml(omTktContract(rec),esc)}
    </div>
    <div class="om-jcfoot">
      <div style="font-family:monospace;font-size:9px;color:var(--muted)">
        ${jc?esc(omFstr(jc.fields,OM_F.JC_REF)):'<span style="color:var(--muted2)">no job card</span>'}
      </div>
      <div style="text-align:right;font-family:monospace;font-size:9px;color:var(--muted2)">
        ${f[TK.reportedAt]?esc(fmtDateTime(f[TK.reportedAt])):''}
      </div>
    </div>
    <div class="om-jccli">\ud83c\udfe2 ${esc(omTktCli(rec)||'\u2014')}</div>
  </div>`;
}

function omFilteredTkts(){
  let list=omTktData.slice();
  if(omTktFilter==='OPEN') list=list.filter(r=>OM_TKT_OPEN.includes(omFstr(r.fields,TK.status)||'New'));
  else if(omTktFilter!=='ALL') list=list.filter(r=>(omFstr(r.fields,TK.status)||'New')===omTktFilter);
  const q=omTktSearchQ.trim().toLowerCase();
  if(q){
    list=list.filter(r=>{
      const f=r.fields, jc=omTktJc(r);
      const hay=[omFstr(f,TK.ref),omFstr(f,TK.subject),omFstr(f,TK.desc),omFstr(f,TK.reportedBy),
        omFstr(f,TK.channel),omFstr(f,TK.category),omFstr(f,TK.status),
        jc?omFstr(jc.fields,OM_F.JC_REF):'', omTktCli(r)].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }
  return list;
}

function omBuildTktChips(){
  const host=document.getElementById('om-tktchips'); if(!host)return;
  const count=(s)=>s==='ALL'?omTktData.length
    :s==='OPEN'?omTktData.filter(r=>OM_TKT_OPEN.includes(omFstr(r.fields,TK.status)||'New')).length
    :omTktData.filter(r=>(omFstr(r.fields,TK.status)||'New')===s).length;
  const chips=['OPEN','ALL'].concat(TICKET_STATUSES);
  host.innerHTML=chips.map(c=>'<div class="om-chip'+(omTktFilter===c?' on':'')
    +'" data-act="omSetTktFilter" data-a1="@el" data-a2="'+esc(c)+'">'
    +esc(c==='OPEN'?'Open':c==='ALL'?'All':c)+' <b>'+count(c)+'</b></div>').join('');
}

function omRenderTickets(){
  const list=omFilteredTkts();
  const host=document.getElementById('om-tktlist');
  if(host) host.innerHTML=list.length?list.map(omTktCard).join('')
    :'<div class="om-empty">No tickets match</div>';
  omBuildTktChips();
}

function omSetTktFilter(el,v){omTktFilter=v;omRenderTickets();}
function omFilterTkts(q){omTktSearchQ=q||'';omRenderTickets();}

function omUpdateTktBadge(){
  const b=document.getElementById('om-tktbadge'); if(!b)return;
  const open=omTktData.filter(r=>OM_TKT_OPEN.includes(omFstr(r.fields,TK.status)||'New')).length;
  b.textContent=open; b.style.display=open?'':'none';
  // Beside it, the tickets still being monitored -- red when any of them has run past its end.
  const m=document.getElementById('om-monbadge'); if(!m)return;
  const mons=omTktData.map(omTktMon).filter(Boolean);
  const ended=mons.filter(x=>x.ended).length;
  m.textContent='\ud83d\udc41 '+mons.length;
  m.style.display=mons.length?'':'none';
  m.classList.toggle('ended',ended>0);
  m.title=mons.length+' ticket(s) under monitoring'+(ended?', '+ended+' past the end date':'');
}

async function omShowTickets(){
  const host=document.getElementById('om-tktlist');
  if(host) host.innerHTML='<div class="om-loading"><span class="om-sp"></span>Loading tickets\u2026</div>';
  try{
    await omLoadTickets();
    omUpdateTktBadge();
    omRenderTickets();
  }catch(e){
    // A role that cannot read tickets must be told that, not shown an empty list that reads
    // as "there are none".
    if(host) host.innerHTML='<div class="om-err">Tickets could not be loaded: '+esc(TX.errorText(e))+'</div>';
  }
}

/**
 * The fault category a visit type implies, where the words genuinely line up.
 *
 * Only the three that mean the same thing are mapped. A Site Inspection is not a fault and a
 * Commissioning is not a complaint; guessing a category for those would put a made-up word on
 * a record somebody later reports on. Absent is the honest answer.
 */
function omCategoryForVisit(type){
  return {
    'Maintenance':'Preventative Maintenance',
    'Emergency Callout':'Emergency Callout',
    'Warranty Assessment':'Warranty Claim',
  }[type] || '';
}

/**
 * Raise the ticket for a visit that was booked straight onto the calendar.
 *
 * WHY. A ticket is the unit of work: it carries the fault, the spares, the resolution and the
 * report. A visit booked from the calendar used to belong to a job card and nothing else, so
 * there was nowhere to record what it found — and the job card's other faults and this one all
 * ran together.
 *
 * Linking the new ticket to the visit sets the visit's own Ticket field too; Airtable keeps
 * both ends of a link in step, so one write does both.
 *
 * @returns {{ok:true, ref:string} | {ok:false, error:string}}
 */
async function omRaiseTicketForVisit(visitRec, m, startISO){
  try{
    const jc=omJcData.find(r=>r.id===m.jcId) || DATA.jobcards.find(r=>r.id===m.jcId);
    // The LINK only. Client Name is a lookup of the client's name and writing it to a link
    // field is a 422 -- and the two share nothing but the word "client".
    // Guards against reading the lookup by mistake: a looked-up client NAME is 'Grootvlei',
    // never 'rec...'. The exact length of an Airtable id is not this code's business, and
    // pinning it to 14 made the guard fail on anything shorter.
    const cli=jc?[].concat(jc.fields[JC.client]||[]).filter(x=>/^rec[A-Za-z0-9]+$/.test(x)):[];
    // What was typed on the form wins; the visit type is only the fallback it was pre-filled
    // from, and matters for a visit saved without the form being opened (a test, a preset).
    const t=m.tkt||{};
    const category=t.category||omCategoryForVisit(m.type);

    const f={
      [TK.jc]:[m.jcId],
      [TK.visits]:[visitRec.id],
      // Internal unless somebody said otherwise: booked by us is what Internal means.
      [TK.channel]:t.channel||'Internal',
      [TK.subject]:m.subject || ((jc&&omFstr(jc.fields,OM_F.JC_REF))||'Site visit'),
      [TK.priority]:m.prio||'Normal',
      // The ticket is born with its visit already on the calendar, so that is what it says.
      // New and Assigned would both leave out the one thing that has actually happened, and
      // whether a technician is named is recorded on the visit itself.
      [TK.status]:'Visit Scheduled',
      [TK.reportedAt]:(t.reportedAt?sastFieldsToUtcISO(t.reportedAt):null)||new Date().toISOString(),
      [TK.createdBy]:(TX.me()&&TX.me().user&&TX.me().user.email)||'',
    };
    if(t.channelDetail) f[TK.channelDetail]=t.channelDetail;
    if(t.asset)         f[TK.asset]=t.asset;
    if(t.errCode)       f[TK.errCode]=t.errCode;
    if(cli.length) f[TK.client]=cli;
    if(category) f[TK.category]=category;
    if(m.notes) f[TK.desc]=m.notes;
    // Typed in wins; otherwise whoever is going.
    const who=t.reportedBy||(m.techId?peopleById[m.techId]:'')||'';
    if(who) f[TK.reportedBy]=who;

    const rec=await tktCreate(f);
    const ref=(rec&&rec.fields&&rec.fields[TK.ref])||'';
    let logError='';
    try{
      await omPost(OM_T.ACT,{
        [OM_F.AL_NOTE]:'['+ref+'] [Internal] Raised for the visit booked on '
          +fmtDateTime(startISO)+(category?' ['+category+']':'')+' '+(m.subject||''),
        [OM_F.AL_JC]:[m.jcId],
        [OM_F.AL_TICKET]:[rec.id],
        [OM_F.AL_TYPE]:'Ticket Logged',
      });
    }catch(e){
      logError=e.message;
    }
    // After the log entry, never before it: the entry belongs to the ticket, and it must not
    // wait on a PDF being built. Filed, not downloaded -- this ticket was raised as a side effect
    // of booking a visit, and a PDF landing in somebody's downloads while they save a calendar
    // entry is noise.
    const form=await omAutoForm('tkt',rec.id,{ download:false });
    return logError ? { ok:true, ref, logError, formError:form.problem } : { ok:true, ref, formError:form.problem };
  }catch(e){
    return { ok:false, error:e.message };
  }
}

// A ticket that is finished is not moved by a side effect. Somebody can still move it by
// hand; nothing else may.
const TKT_TERMINAL=['Resolved','Closed','Cancelled'];

const tktGet = async (id) => ((await TX.api({ op:'get', base: SCHED_BASE, table:'tickets', sub:'ticket',
  recordId:id, params:{ returnFieldsByFieldId:true } })).records || [])[0];

const visitGet = async (id) => ((await TX.api({ op:'get', base: SCHED_BASE, table:'site_visits',
  recordId:id, params:{ returnFieldsByFieldId:true } })).records || [])[0];

// A visit that has already been dealt with is never touched again.
const VISIT_DONE=['Completed','Cancelled'];

/**
 * Bring a finished ticket's visits into line with it.
 *
 * WHY. TKT-2026-0009 was closed while the visit it had been raised for still read "Scheduled"
 * on 30 September. A visit nobody is going to make sits on the calendar as outstanding work,
 * and because Scheduled counts as active it goes on blocking that technician's slot.
 *
 * WHAT IT DECIDES. A visit still in the future is cancelled -- it is not going to happen. A
 * visit already in the past is completed when the ticket was resolved or closed, because the
 * work being finished is what a resolved ticket means, and cancelled when the ticket was
 * cancelled, because then it never happened. A visit with no date is treated as past: there is
 * no future to cancel.
 *
 * Every change is logged against the ticket AND the job card, naming the visit and the reason,
 * so a wrong guess is visible on both and can be put right by hand.
 *
 * @returns {{changed:string[], problems:string[]}}
 */
async function omSyncVisitsToTicket(rec,next){
  const out={ changed:[], problems:[] };
  if(!TKT_TERMINAL.includes(next)) return out;
  const ids=[].concat(rec.fields[TK.visits]||[]).filter(x=>/^rec[A-Za-z0-9]+$/.test(x));
  if(!ids.length) return out;

  const jcId=[].concat(rec.fields[TK.jc]||[])[0]||'';
  const ref=omFstr(rec.fields,TK.ref)||'';
  const now=Date.now();

  for(const id of ids){
    try{
      let v=(typeof DATA==='object'&&DATA&&DATA.visits||[]).find(r=>r.id===id);
      if(!v) v=await visitGet(id);
      if(!v) continue;
      const was=omFstr(v.fields,F.status)||'';
      if(VISIT_DONE.indexOf(was)>=0) continue;

      const startMs=v.fields[F.start]?Date.parse(v.fields[F.start]):NaN;
      const future=!isNaN(startMs)&&startMs>now;
      const to=(next==='Cancelled'||future)?'Cancelled':'Completed';
      if(was===to) continue;

      const up=await atUpdate(T.visits,id,{[F.status]:to},true);
      if(typeof DATA==='object'&&DATA&&DATA.visits){
        const i=DATA.visits.findIndex(r=>r.id===id);
        if(i>=0) DATA.visits[i]=up||DATA.visits[i];
      }
      const vid=omFstr((up&&up.fields)||v.fields,F.visitId)||id;
      out.changed.push(vid+' \u2192 '+to);

      try{
        await omPost(OM_T.ACT,{
          [OM_F.AL_NOTE]:'['+ref+'] Visit '+vid+' '+(was||'(no status)')+' \u2192 '+to
            +' because the ticket was '+next.toLowerCase()
            +(v.fields[F.start]?' (was booked for '+fmtDateTime(v.fields[F.start])+')':''),
          [OM_F.AL_JC]:jcId?[jcId]:[],
          [OM_F.AL_TICKET]:[rec.id],
          [OM_F.AL_TYPE]:to==='Cancelled'?'Visit Cancelled':'Visit Completed',
        });
      }catch(e){ out.problems.push('the entry for visit '+vid+': '+e.message); }
    }catch(e){ out.problems.push('visit '+id+': '+e.message); }
  }
  return out;
}

/**
 * Move a ticket's status. The ONLY way any code here changes one.
 *
 * WHY IT EXISTS. Booking a visit used to set the status directly and write nothing to the
 * activity log, so a status somebody had chosen by hand was overwritten by a side effect with
 * no record of it. On TKT-2026-0008 that read as "the status does not change after I update
 * the ticket": two changes at 16:05 were undone by a visit booked at 16:07, and the log
 * explained neither.
 *
 * Every change now names its old value, its new value and the reason, whoever made it.
 *
 * The calendar is part of a ticket's state, so a move that finishes a ticket also settles
 * the visits booked for it -- see omSyncVisitsToTicket.
 *
 * @returns {{moved:boolean, was?:string, logError?:string, visits?:string[], visitProblems?:string[]}}
 */
async function omMoveTicket(rec,next,because,extra){
  const was=omFstr(rec.fields,TK.status)||'New';
  if(was===next) return { moved:false };
  // Anything that belongs with the move goes in the same write. A resolution saved by a
  // second request could succeed while the status change failed, leaving a ticket that reads
  // as open with a resolution already written on it.
  const patch=Object.assign({[TK.status]:next}, extra||{});
  if(['Resolved','Closed'].includes(next) && !rec.fields[TK.closedAt]){
    patch[TK.closedAt]=new Date().toISOString();
  }
  const up=await tktUpdate(rec.id,patch);        // throws; the caller decides what to say
  if(up) Object.assign(rec.fields,up.fields);

  const out={ moved:true, was };
  try{
    await omPost(OM_T.ACT,{
      [OM_F.AL_NOTE]:'['+(omFstr(rec.fields,TK.ref)||'')+'] Status '+was+' \u2192 '+next
        +(because?' ('+because+')':''),
      [OM_F.AL_JC]:[].concat(rec.fields[TK.jc]||[]),
      [OM_F.AL_TICKET]:[rec.id],
      [OM_F.AL_TYPE]:'Ticket Status Change',
    });
  }catch(e){ out.logError=e.message; }

  // The ticket's own entry is written first: it is the primary record, and a visit failing to
  // settle must not cost us the account of the status change itself.
  const vis=await omSyncVisitsToTicket(rec,next);
  if(vis.changed.length)  out.visits=vis.changed;
  if(vis.problems.length) out.visitProblems=vis.problems;
  return out;
}

// ── Tickets: detail ────────────────────────────────────────────────────────
async function omOpenTicket(id){
  const rec=omTktData.find(r=>r.id===id); if(!rec)return;
  omTktDetailId=id; omPrevView=omCurrentView; omCurrentView='tktdetail';
  document.querySelectorAll('.om-view').forEach(v=>v.classList.remove('active'));
  const host=document.getElementById('om-view-tktdetail');
  host.classList.add('active');
  host.innerHTML='<div class="om-loading"><span class="om-sp"></span>Loading ticket\u2026</div>';

  // Fetched fresh rather than read from the 60-second cache: this is the screen someone acts
  // on, and a stale status here is a second visit booked against a closed fault.
  let acts=[], spares=[];
  try{
    const all=await omFetchFiltered(OM_T.ACT);
    acts=all.filter(r=>[].concat(r.fields[OM_F.AL_TICKET]||[]).includes(id));
  }catch(e){ acts=null; }
  try{
    spares=(await spareAll()).filter(r=>[].concat(r.fields[TKS.ticket]||[]).includes(id));
  }catch(e){ spares=null; }
  await omLoadEquip();
  omBuildTicket(rec,acts,spares);
  omTktLoadFiles(id);
  const sjc=omTktJc(rec); omStockLoad(rec,sjc?sjc.id:'',id);
}


function omBuildTicket(rec,acts,spares){
  const f=rec.fields, jc=omTktJc(rec);
  const st=omFstr(f,TK.status)||'New';
  const pri=omFstr(f,TK.priority)||'Normal';
  const ref=omFstr(f,TK.ref)||'\u2014';
  // DATA.visits holds raw records; normVisit is what turns one into the shape the calendar
  // and every other reader uses.
  const visits=[].concat(f[TK.visits]||[])
    .map(vid=>DATA.visits.find(v=>v.id===vid)).filter(Boolean).map(normVisit)
    .sort((x,y)=>String(x.start).localeCompare(String(y.start)));

  const facts=[
    ['Job card', jc?omFstr(jc.fields,OM_F.JC_REF):''],
    ['Client', omTktCli(rec)],
    ['Site', jc?omFstr(jc.fields,OM_F.JC_SITE):''],
    ['Reported via', omFstr(f,TK.channel)],
    ['Source', omFstr(f,TK.channelDetail)],
    ['Reported by', omFstr(f,TK.reportedBy)],
    ['Reported at', f[TK.reportedAt]?fmtDateTime(f[TK.reportedAt]):''],
    ['Category', omFstr(f,TK.category)],
    ['Asset', omFstr(f,TK.asset)],
    ['Error code', omFstr(f,TK.errCode)],
    ['Monitored by', omFstr(f,TK.monBy)],
    ['Monitoring ends', String(f[TK.monEnds]||'').slice(0,10)],
  ].filter(([,v])=>v).map(([k,v])=>
    `<div class="om-fact"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');

  const visitRows=visits.length?visits.map(v=>
    `<div class="om-tli"><div class="om-tld g"></div>
      <div class="om-tlt">${esc(fmtDate(v.start))} ${esc(fmtTime(v.start))} \u00b7 <span style="color:var(--accent)">${esc(v.type||'')}</span> \u00b7 ${esc(v.status||'')}</div>
      <div class="om-tltx">${esc(v.techNames.join(', ')||'unassigned')}${v.notes?' \u2014 '+esc(v.notes):''}</div>
    </div>`).join('')
    :'<div class="om-empty">No visits booked against this ticket yet.</div>';
  // Why a visit might be missing from this list: only a visit raised FROM a ticket carries
  // the link. One booked straight onto the calendar belongs to the job card, not to any one
  // fault on it, so it cannot appear here.
  const visitNote='<div class="om-hint">A visit appears here when it is booked from this '
    +'ticket. One added straight to the calendar is linked to the job card, not to a ticket.</div>';

  const spareRows = spares===null
    ? '<div class="om-err">Spares could not be read.</div>'
    : spares.length?(`<table class="om-tbl"><tr><th>Code</th><th>Description</th><th>Req</th><th>Issued</th><th>Status</th></tr>`
      +spares.map(sp=>`<tr><td>${esc(omFstr(sp.fields,TKS.code))}</td><td>${esc(omFstr(sp.fields,TKS.desc))}</td>`
        +`<td>${esc(String(sp.fields[TKS.qtyReq]??''))}</td><td>${esc(String(sp.fields[TKS.qtyIssued]??''))}</td>`
        +`<td>${esc(omFstr(sp.fields,TKS.status))}</td></tr>`).join('')+'</table>')
    :'<div class="om-empty">No spares requested.</div>';

  const actRows = acts===null
    ? '<div class="om-err">The activity log could not be read.</div>'
    : acts.length?acts.map((a,i)=>{
        const typ=omFstr(a.fields,OM_F.AL_TYPE);
        return `<div class="om-tli"><div class="om-tld ${i===0?'g':''}"></div>
          <div class="om-tlt">${esc(fmtDateTime(a.createdTime))}${typ?` \u00b7 <span style="color:var(--accent)">${esc(typ)}</span>`:''}</div>
          <div class="om-tltx">${esc(omFstr(a.fields,OM_F.AL_NOTE)||'(no note)')}</div></div>`;
      }).join('')
    :'<div class="om-empty">Nothing logged against this ticket yet.</div>';

  const closed=['Resolved','Closed','Cancelled'].includes(st);
  const canEdit=TX.can('tickets','edit');
  // The current one is IN the row, marked and unclickable. Leaving it out meant the row
  // silently lost a button and the one status you most want to see -- the one it is in --
  // was the only one not on screen.
  const statusBtns=TICKET_STATUSES.map(x=>x===st
    ? `<button class="btn om-now ${omTktStCls(x)}" disabled aria-current="true">\u2713 ${esc(x)}</button>`
    : `<button class="btn ghost sm" data-act="omTktStatus" data-a1="${esc(rec.id)}" data-a2="${esc(x)}">${esc(x)}</button>`
  ).join('');

  document.getElementById('om-view-tktdetail').innerHTML=`
    <div class="om-dhead">
      <button class="btn ghost sm" data-act="omCloseTicket">\u2190 Back</button>
      <div style="flex:1;min-width:0">
        <div class="om-dref">${esc(ref)}</div>
        <div class="om-dtitle">${esc(omFstr(f,TK.subject)||'(no subject)')}</div>
      </div>
      <span class="om-sb ${omTktStCls(st)}">${esc(st)}</span>
      <span class="om-pb ${omPrCls(pri)}">${esc(pri)}</span>
      ${omTktMonFlag(rec)}
    </div>
    <div class="om-dbody">
      ${omConPanel('tkt',rec)}
      <div class="om-acts">
        ${closed?'':`<button class="btn sm" data-act="omBookVisit" data-a1="${esc(rec.id)}">\ud83d\udcc5 ${visits.length?'Schedule another visit':'Schedule site visit'}</button>`}
        ${TX.can('tickets','export')?`<button class="btn ghost sm" data-act="omTktForm" data-a1="${esc(rec.id)}">\ud83d\udcc4 Print ticket form</button>`:''}
        ${TX.can('tickets','export')?`<button class="btn ghost sm" data-act="omCoverSheet" data-a1="tkt" data-a2="${esc(rec.id)}">\ud83d\uddc2 Cover sheet</button>`:''}
        ${TX.can('tickets','export')?`<button class="btn ghost sm" data-act="omTktReport" data-a1="${esc(rec.id)}">\ud83d\udcc4 Download report</button>`:''}
        ${jc&&TX.can('activity_log','edit')?`<button class="btn ghost sm" data-act="omTktPullHistory" data-a1="${esc(rec.id)}">\u2199 Pull job card history</button>`:''}
        ${omTktCanAddFiles()?`<button class="btn ghost sm" data-act="omTktAddFiles">\ud83d\udcce Add photos / files</button>`:''}
        ${omStockBtn(jc?jc.id:'',omFstr(f,TK.ref))}
      </div>
      <div class="om-fcard"><div class="om-fttl">Ticket</div><div class="om-facts">${facts}</div>
        ${canEdit&&!jc?`
        <div style="margin-top:10px">
          <div class="om-hint">No job card is linked to this ticket yet. A site visit can only be booked against one, so attach an existing job card or create one for this ticket.</div>
          <select id="om-tktjcsel" data-search="job cards" style="margin-top:6px"></select>
          <div id="om-tktjcmsg"></div>
          <button class="btn sm" data-act="omTktAttachJc" data-a1="${esc(rec.id)}" style="margin-top:8px">Attach job card</button>
          ${TX.can('job_cards','create')?`<button class="btn ghost sm" data-act="omTktNewJc" data-a1="${esc(rec.id)}" style="margin-top:8px">+ Create job card for this ticket</button>`:''}
        </div>`:''}
      </div>
      ${omFstr(f,TK.desc)?`<div class="om-fcard"><div class="om-fttl">Description</div><div class="om-tltx">${esc(omFstr(f,TK.desc))}</div></div>`:''}
      ${omTktFilesCard(rec)}
      ${omStockCard('tkt',rec,jc?jc.id:'',omFstr(f,TK.ref))}
      <div class="om-fcard"><div class="om-fttl">Site visits</div>${visitRows}${visitNote}</div>
      <div class="om-fcard"><div class="om-fttl">Spares</div>${spareRows}
        ${canEdit&&!closed?`
        <div style="margin-top:10px">
          <div id="om-tktstage"></div>
          <select id="om-tktsparesel" data-search="stock items" data-on="change" data-act="omTktPickSpare" data-a1="@val">
            <option value="">Loading\u2026</option>
          </select>
          <div class="om-hint" id="om-tktsparemsg"></div>
          <button class="btn sm" id="om-tktspareadd" hidden data-act="omTktRequestSpares" data-a1="${esc(rec.id)}"
                  style="margin-top:8px">Request these spares</button>
        </div>`:''}
      </div>
      <div class="om-fcard"><div class="om-fttl">What was done</div>
        ${canEdit?`
        <textarea id="om-tktres" rows="5" placeholder="What fixed it: the work done, parts replaced, readings after."></textarea>
        <div class="om-hint">Saved to the Activity below and printed on the report under Resolution. A ticket cannot be marked Resolved or Closed without it.${omFstr(f,TK.resolution).trim()?' Already recorded \u2014 anything saved now is added to it.':''}</div>
        <div id="om-tktresmsg"></div>
        <button class="btn ghost sm" data-act="omTktSaveResolution" data-a1="${esc(rec.id)}" style="margin-top:8px">Save</button>
        `:`<div class="om-tltx">${esc(omFstr(f,TK.resolution))||'<span class="om-hint">Nothing recorded yet.</span>'}</div>`}
        ${f[TK.closedAt]?`<div class="om-jcmeta" style="margin-top:8px">Closed ${esc(fmtDateTime(f[TK.closedAt]))}</div>`:''}
      </div>
      ${TX.canField('tickets','Ticket Cost','read')?`
      <div class="om-fcard"><div class="om-fttl">Cost</div>
        ${canEdit&&TX.canField('tickets','Ticket Cost','write')?`
        <input type="number" id="om-tktcost" min="0" step="0.01" inputmode="decimal" placeholder="0.00"
               value="${f[TK.cost]==null?'':esc(String(f[TK.cost]))}" style="max-width:180px">
        <div class="om-hint">What this ticket has cost, in rand. Printed in the last column of the ticket list. Leave empty if not known yet.</div>
        <div id="om-tktcostmsg"></div>
        <button class="btn ghost sm" data-act="omTktSaveCost" data-a1="${esc(rec.id)}" style="margin-top:8px">Save cost</button>
        `:`<div class="om-tltx">${f[TK.cost]==null?'<span class="om-hint">Not recorded.</span>':esc(omRand(f[TK.cost]))}</div>`}
      </div>`:''}
      ${canEdit?`
      <div class="om-fcard"><div class="om-fttl">Add a note</div>
        <textarea id="om-tktnote" rows="4" placeholder="What happened on site, what was found, what is still outstanding."></textarea>
        <div id="om-tktnotemsg"></div>
        <button class="btn ghost sm" data-act="omTktAddNote" data-a1="${esc(rec.id)}" style="margin-top:8px">Add note</button>
      </div>`:''}
      <div class="om-fcard"><div class="om-fttl">Monitoring</div>
        ${canEdit?`
        <div class="om-mongrid">
          <label>Monitored by<input type="text" id="om-tktmonby" value="${esc(omFstr(f,TK.monBy))}" placeholder="Who is watching the system"></label>
          <label>Monitoring ends<input type="date" id="om-tktmonends" value="${esc(String(f[TK.monEnds]||'').slice(0,10))}" min="${esc(omSaToday())}"></label>
        </div>
        <div class="om-hint">${st==='Monitoring'
          ?'Change who is monitoring, or extend the end date, then Save changes. The flag turns red once the end date has passed.'
          :'Fill these in, then press Monitoring under Status. The ticket is flagged until it is closed, and the flag turns red once the end date has passed.'}</div>
        <div id="om-tktmonmsg"></div>
        ${st==='Monitoring'?`<button class="btn ghost sm" data-act="omTktSaveMonitoring" data-a1="${esc(rec.id)}" style="margin-top:8px">Save changes</button>`:''}
        `:(omFstr(f,TK.monBy)||f[TK.monEnds]
          ?`<div class="om-tltx">${esc(omFstr(f,TK.monBy)||'\u2014')} until ${esc(String(f[TK.monEnds]||'').slice(0,10)||'\u2014')}</div>`
          :'<div class="om-hint">Not monitored.</div>')}
      </div>
      <div class="om-fcard"><div class="om-fttl">Status \u2014 now ${esc(st)}</div>
        <div class="om-acts">${statusBtns}</div><div id="om-tktmsg"></div></div>
      <div class="om-fcard"><div class="om-fttl">Activity</div>${actRows}</div>
    </div>`;

  // Built just now, so pick.js has not seen either select. The job card list is already in
  // memory; the stock catalogue is fetched on demand.
  omTktSpares=[];
  const jcSel=document.getElementById('om-tktjcsel');
  if(jcSel){
    jcSel.innerHTML='<option value="">\u2014 Select a job card \u2014</option>'
      +[...omJcData].sort((a,b)=>String(b.fields[OM_F.JC_REF]||'').localeCompare(String(a.fields[OM_F.JC_REF]||'')))
        .map(r=>`<option value="${esc(r.id)}">${esc(omFstr(r.fields,OM_F.JC_REF)+' \u2014 '+omCli(r.fields))}</option>`).join('');
    TX.pick.scan(document.getElementById('om-view-tktdetail'));
  }
  omTktWireSpares();
  omTktRenderSpares();
}

/**
 * Book a site visit for a ticket, and put it on the calendar.
 *
 * It reuses openVisitModal rather than building a second form, so the technician-conflict
 * check still runs and the visit is an ordinary Site Visit record -- which is what makes it
 * appear on the calendar like any other. A parallel form would be the one place a
 * double-booking could slip out.
 *
 * The FIRST visit on a ticket is not a return trip, so it is not typed as one. Only a later
 * visit is, because by then somebody has already been out.
 */
function omBookVisit(id){
  const rec=omTktData.find(r=>r.id===id); if(!rec)return;
  const jcId=[].concat(rec.fields[TK.jc]||[])[0];
  if(!jcId){ toast('That ticket has no job card yet. Attach or create one below, then book the visit','bad'); return; }
  const already=[].concat(rec.fields[TK.visits]||[]).length;
  openVisitModal(null,{
    jcId, ticketId:id,
    type: already?'Return Visit':'Fault Investigation',
    prio:omFstr(rec.fields,TK.priority)||'Normal',
  });
}

/**
 * Download the ticket's report.
 *
 * The page sends a record id and gets back a finished PDF. Everything in it is read on the
 * server under this role's own permissions, which is the only way a report can be trusted not
 * to print a field the reader is not allowed to see.
 *
 * tickets:export is Operations and Admin. A Technician gets a plain refusal, not a broken
 * download.
 */
/**
 * Bring the job card's loose activity entries onto this ticket.
 *
 * WHY IT IS A BUTTON AND NOT AUTOMATIC. Most of a job card's history predates its tickets:
 * visits scheduled, rescheduled and completed, the technician's comment about what was found,
 * status changes. All of it is written against the job card alone, so a ticket raised later --
 * and its report -- shows none of it, which on TKT-2026-0041 meant a report with two entries
 * against eleven on the card. Whether that history belongs to THIS fault is a judgement only
 * the person reading it can make, so they press the button.
 *
 * WHAT IT WILL NOT DO. An entry already linked to another ticket is never touched. Two faults
 * on one installation are common, and quietly moving one fault's history onto another's report
 * would be worse than leaving it where it is.
 */
/**
 * Offer the job card's history for this ticket, one entry at a time.
 *
 * WHY IT IS A CHOICE AND NOT A SWEEP. OM-2026-0138 carries two tickets. Its history is one
 * column of entries covering both faults, and only the person reading it knows which comment
 * belongs to which. Taking the lot would put one fault's account on the other's report, which
 * is the same wrong answer as taking none.
 *
 * WHAT IS OFFERED. Entries on this ticket's job card that carry no ticket link. Anything
 * already linked -- to this ticket or another -- is listed for context and cannot be picked:
 * moving an entry off another ticket is not something to do by accident.
 */
async function omTktPullHistory(id){
  const msg=document.getElementById('om-tktmsg');
  // The cache is emptied by anything that changes a ticket -- including a pull -- so reading
  // only from it meant the button worked once and then did nothing at all, silently, which is
  // indistinguishable from a broken button.
  let rec=omTktData.find(r=>r.id===id);
  if(!rec){ try{ rec=await tktGet(id); }catch(e){ rec=null; } }
  if(!rec){
    if(msg) msg.innerHTML='<div class="om-err">\u2715 This ticket could not be read. Reload and try again.</div>';
    return;
  }
  const jcId=[].concat(rec.fields[TK.jc]||[])[0];
  if(!jcId){
    if(msg) msg.innerHTML='<div class="om-err">\u26a0 This ticket has no job card, so there is no history to pull.</div>';
    return;
  }

  if(msg) msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Reading the job card\u2026</div>';

  let loose=[], mine=0, others=0;
  try{
    const all=await omFetchFiltered(OM_T.ACT);
    for(const a of all){
      if(!([].concat(a.fields[OM_F.AL_JC]||[]).includes(jcId))) continue;
      const on=[].concat(a.fields[OM_F.AL_TICKET]||[]);
      if(on.includes(id)) { mine++; continue; }
      if(on.length) { others++; continue; }   // another fault's history: not ours to take
      loose.push(a);
    }
  }catch(e){
    if(msg) msg.innerHTML='<div class="om-err">\u2715 The activity log could not be read: '+esc(TX.errorText(e))+'</div>';
    return;
  }

  if(!loose.length){
    if(msg) msg.innerHTML='<div class="om-ok">\u2713 Nothing to pull \u2014 '+mine+' entr'+(mine===1?'y is':'ies are')
      +' already on this ticket'+(others?', and '+others+' belong'+(others===1?'s':'')+' to another ticket':'')+'.</div>';
    return;
  }

  // Newest first, the way the activity strip above it reads.
  loose.sort((a,b)=>String(b.createdTime).localeCompare(String(a.createdTime)));

  const rows=loose.map(a=>{
    const typ=omFstr(a.fields,OM_F.AL_TYPE)||'Entry';
    const note=omFstr(a.fields,OM_F.AL_NOTE)||'(no note)';
    return '<label class="om-pull-row">'
      +'<input type="checkbox" value="'+esc(a.id)+'">'
      +'<span class="om-pull-when">'+esc(fmtDateTime(a.createdTime))+'</span>'
      +'<span class="om-pull-type">'+esc(typ)+'</span>'
      +'<span class="om-pull-note">'+esc(note)+'</span>'
      +'</label>';
  }).join('');

  if(msg){
    msg.innerHTML='<div class="om-pull" id="om-pullbox">'
      +'<div class="om-fttl">Job card history \u2014 choose what belongs to this ticket</div>'
      +'<div class="om-hint">Whatever you pick stays on the job card as well; it is linked to '
      +'this ticket, not moved to it.'
      +(mine?' '+mine+' entr'+(mine===1?'y is':'ies are')+' already here.':'')
      +(others?' '+others+' belong'+(others===1?'s':'')+' to another ticket and cannot be picked.':'')
      +'</div>'
      +'<div class="om-pull-bar">'
      +'<button class="btn ghost sm" data-act="omPullAll">Select all</button>'
      +'<button class="btn ghost sm" data-act="omPullNone">Clear</button>'
      +'<span class="om-pull-count" id="om-pullcount">0 of '+loose.length+' chosen</span>'
      +'</div>'
      +'<div class="om-pull-list" id="om-pulllist" data-on="change" data-act="omPullCount">'+rows+'</div>'
      +'<div class="om-pull-bar">'
      +'<button class="btn sm" data-act="omPullApply" data-a1="'+esc(id)+'">Link the chosen entries</button>'
      +'<button class="btn ghost sm" data-act="omPullCancel">Cancel</button>'
      +'</div></div>';
  }
}

/** Every checkbox in the picker, or an empty list when it is not open. */
function omPullBoxes(){
  const host=document.getElementById('om-pulllist');
  return host?[...host.querySelectorAll('input[type="checkbox"]')]:[];
}

function omPullCount(){
  const boxes=omPullBoxes();
  const n=boxes.filter(b=>b.checked).length;
  const el=document.getElementById('om-pullcount');
  if(el) el.textContent=n+' of '+boxes.length+' chosen';
}

function omPullAll(){ omPullBoxes().forEach(b=>{ b.checked=true; }); omPullCount(); }
function omPullNone(){ omPullBoxes().forEach(b=>{ b.checked=false; }); omPullCount(); }
function omPullCancel(){ const m=document.getElementById('om-tktmsg'); if(m) m.innerHTML=''; }

/**
 * Link the entries that were ticked, and nothing else.
 *
 * Read off the boxes at the moment of pressing rather than kept in a variable as they are
 * ticked: the list is the state, and a second copy of it is a second thing to get wrong.
 */
async function omPullApply(id){
  const picked=omPullBoxes().filter(b=>b.checked).map(b=>b.value);
  const msg=document.getElementById('om-tktmsg');
  if(!picked.length){
    const c=document.getElementById('om-pullcount');
    if(c) c.textContent='nothing chosen yet \u2014 tick the entries that belong to this ticket';
    return;
  }

  let rec=omTktData.find(r=>r.id===id);
  if(!rec){ try{ rec=await tktGet(id); }catch(e){ rec=null; } }
  const ref=rec?(omFstr(rec.fields,TK.ref)||''):'';
  const jcId=rec?[].concat(rec.fields[TK.jc]||[])[0]:'';

  if(msg) msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Linking '+picked.length+'\u2026</div>';

  let done=0; const failed=[];
  // The message from the FIRST refusal. They are all the same refusal in practice -- a role
  // that may not write one activity entry may not write any -- and "3 did not link. Try again."
  // told somebody to do the one thing that could not possibly work.
  let why='';
  for(const aid of picked){
    try{
      // The ticket link is ADDED; the job card link is left exactly as it is. An entry belongs
      // to both, and the job card's own history must not lose it.
      await omPatch(OM_T.ACT,aid,{ [OM_F.AL_TICKET]:[id] });
      done++;
    }catch(e){ failed.push(aid); if(!why) why=TX.errorText(e)||''; }
  }

  if(done){
    try{
      await omPost(OM_T.ACT,{
        [OM_F.AL_NOTE]:'['+ref+'] '+done+' earlier job card entr'+(done===1?'y':'ies')
          +' pulled onto this ticket, chosen by hand, so the report carries the history of this fault.',
        [OM_F.AL_JC]:jcId?[jcId]:[],
        [OM_F.AL_TICKET]:[id],
        [OM_F.AL_TYPE]:'System',
      });
    }catch(e){ failed.push('the entry recording the pull'); }
  }

  omTktData=[];
  await omOpenTicket(id);
  const m2=document.getElementById('om-tktmsg');
  if(m2){
    m2.innerHTML=(done?'<div class="om-ok">\u2713 '+done+' entr'+(done===1?'y':'ies')+' pulled in.</div>':'')
      +(failed.length?'<div class="om-err">\u2715 '+failed.length+' entr'+(failed.length===1?'y':'ies')
        +' could not be linked'+(why?': '+esc(why):'.')
        +'<div class="om-hint">Linking writes to the activity log. If your role may not edit it, '
        +'nothing here will change that \u2014 ask an administrator to grant it, or have somebody '
        +'with Operations rights do the pull.</div></div>':'');
  }
}

/**
 * Build and download the printed job card.
 *
 * The browser sends a record id and nothing else; everything on the sheet is read on the
 * server under this role's own permissions. See api/jobcard-form.js.
 */
async function omJcForm(id,base){
  // Only New Job Card's C&I path names a base; every other caller prints from the scheduler's.
  base=base===NJC_CI?NJC_CI:SCHED_BASE;
  const btn=document.querySelector('[data-act="omJcForm"][data-a1="'+id+'"]');
  const was=btn?btn.textContent:'';
  if(btn){ btn.disabled=true; btn.textContent='Building\u2026'; }
  try{
    const r=await TX.request('/api/jobcard-form',{ jobCardId:id, base });
    // base64 -> bytes. A PDF is binary; anything that treats it as text corrupts it.
    const bin=atob(r.content);
    const bytes=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
    const url=URL.createObjectURL(new Blob([bytes],{type:r.contentType||'application/pdf'}));
    const a=document.createElement('a');
    a.href=url; a.download=r.filename||'job-card.pdf';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),4000);
  }catch(e){
    const m=document.getElementById('njc-msg');
    if(m) m.innerHTML='<div class="om-err">\u2715 The job card could not be built: '
      +esc(TX.errorText(e))+'</div>';
    else toast('The job card could not be built: '+TX.errorText(e),'bad');
  }
  if(btn){ btn.disabled=false; btn.textContent=was; }
}

/**
 * The printed form for a job card or ticket that has just been raised: built on the server,
 * a copy filed in Documents against the job card, and (unless told not to) downloaded.
 *
 * Called by every place that raises one, so "every new job card / ticket has its form" does not
 * depend on anybody pressing Print. The server decides what is printed and whether a copy may
 * be filed (job_cards:export or tickets:export to build it, documents:create to keep it); this
 * only reports what happened.
 *
 * Never throws: the record is already saved, and a form that could not be built must not read
 * as the job card or ticket itself having failed.
 *
 * @returns {Promise<{html:string, problem:string}>} a line for the message area, and a plain
 *   reason when something did not happen that should have
 */
async function omAutoForm(kind,id,opts){
  const jc=kind==='jc';
  const what=jc?'Job card form':'Ticket form';
  const download=!(opts&&opts.download===false);
  // A role without the print right never gets a form; that is the permission model, not a fault.
  if(!TX.can(jc?'job_cards':'tickets','export')){
    return { html:'<div class="om-hint">'+what+' not produced: your role may not print '
      +(jc?'job cards':'tickets')+'.</div>', problem:'' };
  }
  try{
    const r=await TX.request(jc?'/api/jobcard-form':'/api/ticket-report',
      jc?{ jobCardId:id, base:(opts&&opts.base===NJC_CI)?NJC_CI:SCHED_BASE, file:true }
        :{ ticketId:id, base:SCHED_BASE, form:true, file:true });
    if(download) omDownloadPdf(r,jc?'job-card.pdf':'ticket-form.pdf');
    const f=r.filed||{};
    const got=download?' and downloaded':'';
    if(f.ok||f.reason==='already_filed'){
      return { html:'<div class="om-ok">\u2713 '+what+' saved to the job card\u2019s documents'+got+'</div>', problem:'' };
    }
    // Not a fault: a ticket raised against a client alone has nowhere to file it yet.
    // omTktLinkJc files it once a job card is attached.
    if(f.reason==='no_job_card'){
      return { html:'<div class="om-ok">\u2713 '+what+(download?' downloaded':' built')
        +'. It is saved to the job card\u2019s documents once one is attached.</div>', problem:'' };
    }
    const why=f.detail||f.reason||'unknown reason';
    return { html:'<div class="om-err">\u26a0 '+what+(download?' downloaded, but':'')
      +' not saved to the job card\u2019s documents: '+esc(why)+'</div>', problem:'not saved: '+why };
  }catch(e){
    const why=TX.errorText(e);
    return { html:'<div class="om-err">\u26a0 The '+what.toLowerCase()+' could not be built: '+esc(why)+'</div>',
      problem:'could not be built: '+why };
  }
}

/** Print a ticket's form again, as it stands now. Nothing is filed. */
/**
 * The O&M cover sheet ("Operations Maintenance & Service Assessment Form", Raymond 5 Nov 2026) for
 * a ticket or a job card, built on the server from the record as it stands now
 * (api/_lib/coversheet.js) and downloaded. Never filed: it summarises the record, so a filed copy
 * would be stale as soon as the job moved on. The same export right as the other printed forms.
 */
async function omCoverSheet(kind,id){
  const btn=document.querySelector('[data-act="omCoverSheet"][data-a2="'+id+'"]');
  const was=btn?btn.textContent:'';
  if(btn){ btn.disabled=true; btn.textContent='Building\u2026'; }
  try{
    const r=kind==='jc'
      ?await TX.request('/api/jobcard-form',{ jobCardId:id, base:SCHED_BASE, cover:true })
      :await TX.request('/api/ticket-report',{ ticketId:id, base:SCHED_BASE, cover:true });
    omDownloadPdf(r,'cover-sheet.pdf');
    toast('Cover sheet downloaded','ok');
  }catch(e){
    toast('The cover sheet could not be built: '+TX.errorText(e),'bad');
  }finally{
    if(btn){ btn.disabled=false; btn.textContent=was; }
  }
}

async function omTktForm(id){
  const btn=document.querySelector('[data-act="omTktForm"]');
  const was=btn?btn.textContent:'';
  if(btn){ btn.disabled=true; btn.textContent='Building\u2026'; }
  try{
    const r=await TX.request('/api/ticket-report',{ ticketId:id, base:SCHED_BASE, form:true });
    omDownloadPdf(r,'ticket-form.pdf');
    toast('Ticket form downloaded','ok');
  }catch(e){
    toast('Ticket form failed: '+TX.errorText(e),'bad');
  }finally{
    if(btn){ btn.disabled=false; btn.textContent=was; }
  }
}

/** Hand a PDF the server built to the browser as a download. */
function omDownloadPdf(r,fallbackName){
  // base64 -> bytes. A PDF is binary; anything that treats it as text corrupts it.
  const bin=atob(r.content);
  const bytes=new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
  const url=URL.createObjectURL(new Blob([bytes],{type:r.contentType||'application/pdf'}));
  const a=document.createElement('a');
  a.href=url; a.download=r.filename||fallbackName;
  document.body.appendChild(a); a.click(); a.remove();
  // Revoked on a later turn of the loop: revoking immediately cancels the download in
  // some browsers before it has started.
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}

/**
 * Print the tickets under the chip that is selected, as a PDF the server builds.
 *
 * The chip goes as a name; the server applies it to what it reads itself. With a search typed,
 * the ids on screen go too, and the server prints only those of them that are under the chip.
 */
// Print and Excel send the same selection -- status, search (as the ids on screen), sort -- and
// the server builds both from the same rows, so the sheet and the printout never disagree.
const omTktExcelList=()=>omTktPrintList('xlsx');
async function omTktPrintList(format){
  const xlsx=format==='xlsx';
  const btn=document.getElementById(xlsx?'tktExcelTop':'tktPrintTop');
  const was=btn?btn.textContent:'';
  if(btn){ btn.disabled=true; btn.textContent='Building\u2026'; }
  try{
    const q=omTktSearchQ.trim();
    const list={ status:omTktFilter, ...omTktPrintOrder() };
    if(xlsx) list.format='xlsx';
    if(q){ list.search=q; list.ids=omFilteredTkts().map(r=>r.id); }
    const r=await TX.request('/api/ticket-report',{ list, base:SCHED_BASE });
    omDownloadPdf(r,xlsx?'tickets.xlsx':'tickets.pdf');
    toast((r.count===1?'1 ticket':(r.count||0)+' tickets')+' \u2014 '+(xlsx?'Excel file':'PDF')+' downloaded','ok');
  }catch(e){
    toast((xlsx?'Export':'Print')+' failed: '+TX.errorText(e),'bad');
  }finally{
    if(btn){ btn.disabled=false; btn.textContent=was; }
  }
}

// ── stock requests, picking slips, delivery notes and BOMs ─────────────────
//
// Raymond, 10 Dec 2026: an SR raised from a ticket or job card, "with the same functionality and
// rules as the workflow in the delivery application for creating the SR - PS - DN - add to a BOM".
// He chose to open the delivery app for it rather than copy its rules here, so there is one set:
// "New stock request" opens its New SR screen with this job card chosen and the ticket in Notes
// (shell.js readLink / TX.requests.newFor there), and every Open below opens the record on its own
// screen. This app only READS these tables: /api/at refuses any write to them (T.DELIVERY_OWNED).
// The delivery app works in C&I and O&M, so none of this is offered in RES.
// Change the link's shape here and in the delivery app's shell.js together.

const DELIVERY_APP='https://tagex-delivery-vercel.vercel.app';
// Module, the job card's link to it, the delivery app's name for it in a link, number, status, date.
const STOCK_KINDS=[
  ['stock_requests','BOM Sheets','sr','Stock requests','Request Number','Request Status','Date of Request'],
  ['picking_slips','Picking Slips','ps','Picking slips','PS Number','Status','Created Date'],
  ['delivery_notes','Delivery Notes','dn','Delivery notes','DN Number','Status','Delivery Date'],
  ['tagex_bom','TAGEX BOMs','bom','TAGEX BOMs','BOM Number','BOM Status','Created At'],
];

function omStockLink(q){ return DELIVERY_APP+'/?'+new URLSearchParams(q).toString(); }
function omStockHere(){ return SCHED_BASE==='OM'; }
function omStockCanSee(){ return STOCK_KINDS.some(k=>TX.can(k[0],'view')); }
function omStockCanRaise(){ return omStockHere()&&TX.can('stock_requests','create'); }

/** "New stock request" for the action row: a link into the delivery app, or nothing. */
function omStockBtn(jcId,ticketRef){
  if(!omStockCanRaise()||!jcId)return '';
  const q={ open:'sr-new', base:SCHED_BASE, jc:jcId };
  if(ticketRef)q.ticket=ticketRef;
  return `<a class="btn ghost sm om-stocknew" href="${esc(omStockLink(q))}" target="_blank" rel="noopener">📦 New stock request</a>`;
}

/** The card, drawn empty; omStockLoad fills it. kind is 'jc' or 'tkt'. */
function omStockCard(kind,rec,jcId,ticketRef){
  if(!omStockCanSee()&&!omStockCanRaise())return '';
  let body;
  if(!omStockHere()){
    body='<div class="om-hint">Stock requests, picking slips, delivery notes and BOMs are in the delivery app, which works in O&amp;M and C&amp;I. Switch the scheduler to O&amp;M to see them here.</div>';
  }else if(!jcId){
    body='<div class="om-hint">A stock request is raised against a job card. Attach or create a job card for this ticket first.</div>';
  }else{
    body=`<div id="om-stocklist" data-for="${esc(rec.id)}">${omStockCanSee()?'<div class="om-loading"><span class="om-sp"></span>Loading stock…</div>':''}</div>
      ${omStockCanRaise()?`<div style="margin-top:10px">${omStockBtn(jcId,ticketRef)}
        <div class="om-hint">Opens the delivery app's New stock request on this job card${ticketRef?', with the ticket in Notes':''}. Counting, picking slips, delivery notes and adding to a BOM carry on there, under its rules.</div></div>`:''}`;
  }
  return `<div class="om-fcard" id="om-stockcard"><div class="om-fttl">Stock</div>${body}</div>`;
}

const omStockDate=(v)=>{ const s=String(v||'').trim(); if(!s)return ''; return /^\d{4}-\d{2}-\d{2}T/.test(s)?fmtDate(s):s.slice(0,10); };
const omStockSel=(v)=>(v&&typeof v==='object'?v.name:v)||'';
const omStockIds=(v)=>[].concat(v||[]).map(x=>(x&&typeof x==='object')?x.id:x).filter(Boolean);

/**
 * Fill the card: the job card's own links (and, on a ticket, the slips linked to the ticket), each
 * table read by record id under the role's own rights. A table the role may not view is left out.
 */
async function omStockLoad(rec,jcId,ticketId){
  const host=document.getElementById('om-stocklist');
  if(!host||!omStockHere()||!jcId||!omStockCanSee())return;
  const still=()=>{ const h=document.getElementById('om-stocklist'); return h&&h.getAttribute('data-for')===rec.id?h:null; };
  try{
    const jc=((await TX.get(SCHED_BASE,'job_cards',jcId)).records||[])[0];
    const links={};
    for(const k of STOCK_KINDS) links[k[0]]=omStockIds(jc&&jc.fields[k[1]]);
    if(ticketId){
      const t=((await TX.get(SCHED_BASE,'tickets',ticketId,{ sub:'ticket' })).records||[])[0];
      links.picking_slips=[...new Set(links.picking_slips.concat(omStockIds(t&&t.fields['Picking Slips'])))];
    }
    const groups=[];
    for(const [mod,,kind,label,numF,statF,dateF] of STOCK_KINDS){
      const ids=links[mod];
      if(!TX.can(mod,'view')||!ids.length)continue;
      const r=await TX.list(SCHED_BASE,mod,{ filterByFormula:'OR('+ids.slice(0,100).map(i=>'RECORD_ID()="'+i+'"').join(',')+')',
        fields:[numF,statF,dateF] });
      const rows=(r.records||[]).sort((a,b)=>String(b.createdTime||'').localeCompare(String(a.createdTime||'')));
      if(rows.length)groups.push({ kind,label,rows,numF,statF,dateF });
    }
    const h=still(); if(!h)return;
    h.innerHTML=groups.length?groups.map(g=>`<div class="om-slbl" style="margin-top:8px">${esc(g.label)} (${g.rows.length})</div>`
      +g.rows.map(r=>{
        const st=omStockSel(r.fields[g.statF]);
        return `<div class="om-tli"><div class="om-tld ${/cancel/i.test(st)?'':'g'}"></div>
          <div class="om-tlt">${esc(r.fields[g.numF]||'(no number yet)')}${st?` · <span style="color:var(--accent)">${esc(st)}</span>`:''}${omStockDate(r.fields[g.dateF])?' · '+esc(omStockDate(r.fields[g.dateF])):''}</div>
          <div class="om-tltx"><a class="btn ghost sm" data-stock="${esc(g.kind)}" href="${esc(omStockLink({ open:g.kind, base:SCHED_BASE, id:r.id }))}" target="_blank" rel="noopener">Open in the delivery app</a></div></div>`;
      }).join('')).join('')
      :'<div class="om-empty">No stock requests, picking slips, delivery notes or BOMs on this job card yet.</div>';
  }catch(e){
    const h=still(); if(h)h.innerHTML='<div class="om-err">Stock could not be read: '+esc(TX.errorText(e))+'</div>';
  }
}

// ── photos and files on a ticket ───────────────────────────────────────────
//
// Raymond, 9 Dec 2026. Each file is a Documents record linked to the ticket (and to its job card),
// made by /api/ticket-files, which checks it and keeps quotes and invoices Confidential. The
// browser never sees an Airtable link: a file is opened by fetching its bytes through the server.
// Photos are shrunk here first, because a request over ~4.5 MB is refused before it arrives.

const TKF_MAX=3*1024*1024;      // the server's limit, inside Vercel's ceiling once base64'd
const TKF_EDGE=2400;            // long edge a photo is shrunk to; plenty to read a serial plate
const TKF_ACCEPT='image/*,.pdf,.doc,.docx,.xls,.xlsx';
const TKF_KINDS=[['auto','Photo or file (worked out)'],['photo','Photo'],['report','Report'],['quote','Supplier quote'],['invoice','Invoice'],['other','Other document']];
let omTkfFiles=[];

function omTktCanAddFiles(){ return TX.can('tickets','view')&&TX.can('documents','create'); }

function omTktFilesCard(rec){
  if(!TX.can('documents','view')&&!omTktCanAddFiles())return '';
  return `<div class="om-fcard" id="om-tktfilecard"><div class="om-fttl">Photos and files</div>
    <div id="om-tktfiles">${TX.can('documents','view')?'<div class="om-loading"><span class="om-sp"></span>Loading files…</div>':''}</div>
    ${omTktCanAddFiles()?`
    <div style="margin-top:10px">
      <label class="om-hint" for="om-tktfilekind">What are you adding?</label>
      <select id="om-tktfilekind">${TKF_KINDS.map(([v,t])=>`<option value="${v}">${esc(t)}</option>`).join('')}</select>
      <input type="file" id="om-tktfile" multiple accept="${TKF_ACCEPT}" hidden
             data-on="change" data-act="omTktFilesPicked" data-a1="${esc(rec.id)}" data-a2="@el">
      <button class="btn sm" data-act="omTktAddFiles" style="margin-top:8px">📎 Choose photos / files</button>
      <div class="om-hint">Photos, PDF, Word and Excel, up to 3 MB each (photos are shrunk to fit). Quotes and invoices are filed Confidential. ID documents, bank statements and other FICA papers are refused.</div>
      <div id="om-tktfilemsg"></div>
    </div>`:''}
  </div>`;
}

function omTkfSize(n){ return n<1024?n+' B':n<1048576?Math.round(n/1024)+' KB':(n/1048576).toFixed(1)+' MB'; }

function omTkfRender(){
  const host=document.getElementById('om-tktfiles'); if(!host)return;
  host.innerHTML=omTkfFiles.length?omTkfFiles.map(f=>{
    const img=/^image\//i.test(f.contentType||'');
    return `<div class="om-tli"><div class="om-tld ${img?'g':''}"></div>
      <div class="om-tlt">${img?'📷':'📄'} ${esc(f.filename||f.name)}${f.sensitivity==='Confidential'?' · <span style="color:var(--accent)">Confidential</span>':''}</div>
      <div class="om-tltx">${esc(f.type||'')}${f.size?' · '+esc(omTkfSize(f.size)):''}${f.created?' · '+esc(fmtDateTime(f.created)):''}
        <button class="btn ghost sm" data-act="omTktOpenFile" data-a1="${esc(omTktDetailId||'')}" data-a2="${esc(f.id)}" style="margin-left:6px">Open</button></div></div>`;
  }).join(''):'<div class="om-empty">No photos or files on this ticket yet.</div>';
}

async function omTktLoadFiles(id){
  const host=document.getElementById('om-tktfiles');
  if(!host||!TX.can('documents','view'))return;
  try{
    const r=await TX.request('/api/ticket-files',{ op:'list', base:SCHED_BASE, ticketId:id });
    if(omTktDetailId!==id)return;          // the user has moved on to another ticket
    omTkfFiles=r.files||[];
    omTkfRender();
    if(r.hidden)host.insertAdjacentHTML('beforeend',`<div class="om-hint">${r.hidden} more outside your access.</div>`);
  }catch(e){
    if(omTktDetailId===id)host.innerHTML='<div class="om-err">Files could not be read: '+esc(TX.errorText(e))+'</div>';
  }
}

function omTktAddFiles(){
  const inp=document.getElementById('om-tktfile'); if(!inp)return;
  const card=document.getElementById('om-tktfilecard');
  if(card&&card.scrollIntoView)card.scrollIntoView({behavior:'smooth',block:'center'});
  inp.click();
}

/** A photo shrunk to TKF_EDGE and re-encoded as JPEG when it is larger; anything else as it is. */
function omTkfPrepare(file){
  return new Promise(resolve=>{
    if(!/^image\/(jpeg|png|webp|bmp)$/i.test(file.type||'')){ resolve({blob:file,type:file.type,name:file.name}); return; }
    const url=URL.createObjectURL(file); const img=new Image();
    img.onload=()=>{
      URL.revokeObjectURL(url);
      const long=Math.max(img.width,img.height), scale=long>TKF_EDGE?TKF_EDGE/long:1;
      if(scale===1&&file.size<=TKF_MAX){ resolve({blob:file,type:file.type,name:file.name}); return; }
      const c=document.createElement('canvas');
      c.width=Math.round(img.width*scale); c.height=Math.round(img.height*scale);
      c.getContext('2d').drawImage(img,0,0,c.width,c.height);
      c.toBlob(b=>resolve(b?{blob:b,type:'image/jpeg',name:file.name.replace(/\.[^.]+$/,'')+'.jpg'}:{blob:file,type:file.type,name:file.name}),'image/jpeg',0.85);
    };
    img.onerror=()=>{ URL.revokeObjectURL(url); resolve({blob:file,type:file.type,name:file.name}); };
    img.src=url;
  });
}

function omTkfBase64(blob){
  return new Promise((resolve,reject)=>{
    const r=new FileReader();
    r.onload=()=>resolve(String(r.result).replace(/^data:[^,]*,/,''));
    r.onerror=()=>reject(new Error('The file could not be read.'));
    r.readAsDataURL(blob);
  });
}

async function omTktFilesPicked(id,inp){
  const files=[...((inp&&inp.files)||[])];
  if(inp)inp.value='';                     // so choosing the same file again fires change again
  if(!files.length)return;
  const msg=document.getElementById('om-tktfilemsg');
  const kindSel=document.getElementById('om-tktfilekind');
  const chosen=kindSel?kindSel.value:'auto';
  const say=(t,cls)=>{ if(msg)msg.innerHTML=`<div class="${cls||'om-hint'}">${t}</div>`; };
  const done=[], failed=[];
  for(let i=0;i<files.length;i++){
    const file=files[i];
    say(`Adding ${i+1} of ${files.length}: ${esc(file.name)}…`);
    try{
      const prep=await omTkfPrepare(file);
      if(prep.blob.size>TKF_MAX)throw new Error(`${omTkfSize(prep.blob.size)}, over the 3 MB limit.`);
      const kind=chosen!=='auto'?chosen:(/^image\//i.test(prep.type||'')?'photo':'other');
      const req={ op:'upload', base:SCHED_BASE, ticketId:id, kind, filename:prep.name,
        contentType:prep.type||'application/octet-stream', content:await omTkfBase64(prep.blob) };
      try{ await TX.request('/api/ticket-files',req); }
      catch(e){
        // The server could not read it: a person says what it is, and that is recorded.
        if(e.reason!=='review_required')throw e;
        const q=(kind==='quote'||kind==='invoice')
          ?' holds no ID, passport or other personal documents?'
          :' holds only operational information (no ID, bank or FICA papers)?';
        if(!window.confirm(file.name+': the contents could not be read automatically.\n\nConfirm that it'+q))throw new Error('Not added: not confirmed.');
        await TX.request('/api/ticket-files',{ ...req, confirmedOperational:true });
      }
      done.push(file.name);
    }catch(e){ failed.push(esc(file.name)+': '+esc(TX.errorText(e))); }
  }
  say((done.length?`Added ${done.length} file${done.length===1?'':'s'}.`:'')
    +(failed.length?'<br>'+failed.join('<br>'):''), failed.length?'om-err':'om-hint');
  if(done.length){ toast(`Added ${done.length} file${done.length===1?'':'s'} to the ticket`,'ok'); omTktLoadFiles(id); }
}

async function omTktOpenFile(id,docId){
  try{
    const r=await TX.request('/api/ticket-files',{ op:'open', base:SCHED_BASE, ticketId:id, documentId:docId });
    omDownloadPdf(r,'ticket-file');
  }catch(e){ toast('Could not open the file: '+TX.errorText(e),'bad'); }
}

async function omTktReport(id){
  const btn=document.querySelector('[data-act="omTktReport"]');
  const was=btn?btn.textContent:'';
  if(btn){ btn.disabled=true; btn.textContent='Building\u2026'; }
  try{
    const r=await TX.request('/api/ticket-report',{ ticketId:id, base:SCHED_BASE });
    omDownloadPdf(r,'ticket-report.pdf');
    toast('Report downloaded','ok');
  }catch(e){
    toast('Report failed: '+TX.errorText(e),'bad');
  }finally{
    if(btn){ btn.disabled=false; btn.textContent=was; }
  }
}

// ── requesting spares without a visit ──────────────────────────────────────
//
// A spare row can name the visit it is for, and when one is booked it does. But the warehouse
// wants to know what is needed as soon as anybody knows it, which is usually before a date has
// been agreed. So parts can be asked for against the ticket alone; saveVisit then attaches any
// that are still loose to the visit it creates.

function omTktRenderSpares(){
  const host=document.getElementById('om-tktstage'); if(!host)return;
  host.innerHTML=omTktSpares.length?omTktSpares.map((l,i)=>
    `<div class="om-spare">
       <div class="om-sparetxt"><b>${esc(l.code)}</b><span>${esc(l.desc)}</span></div>
       <div class="om-stepper">
         <button type="button" class="om-step" data-act="omTktSpareStep" data-a1="${i}" data-a2="dec" aria-label="One fewer">\u2212</button>
         <span class="om-qty">${l.qty}</span>
         <button type="button" class="om-step" data-act="omTktSpareStep" data-a1="${i}" data-a2="inc" aria-label="One more">+</button>
         <button type="button" class="om-step om-x" data-act="omTktSpareStep" data-a1="${i}" data-a2="rm" aria-label="Remove">\u00d7</button>
       </div>
     </div>`).join('')
    :'';
  const btn=document.getElementById('om-tktspareadd');
  if(btn) btn.hidden=!omTktSpares.length;
}

function omTktSpareStep(i,what){
  const line=omTktSpares[+i]; if(!line)return;
  if(what==='inc') line.qty+=1;
  else if(what==='dec') line.qty=Math.max(1,line.qty-1);
  else omTktSpares.splice(+i,1);
  omTktRenderSpares();
}

function omTktPickSpare(v){
  const item=(STOCK||[]).find(x=>x.id===v); if(!item)return;
  const have=omTktSpares.find(l=>l.id===item.id);
  if(have) have.qty+=1;                  // twice means two of it, not two lines
  else omTktSpares.push({id:item.id,code:item.code,desc:item.desc,unit:item.unit,qty:1});
  const sel=document.getElementById('om-tktsparesel'); if(sel) sel.value='';
  omTktRenderSpares();
}

/** Fill the ticket screen's picker, lazily, the first time the screen is drawn. */
function omTktWireSpares(){
  const sel=document.getElementById('om-tktsparesel');
  const msg=document.getElementById('om-tktsparemsg');
  if(!sel||!msg) return;
  msg.textContent='Loading the stock catalogue\u2026';
  loadStock().then((rows)=>{
    sel.innerHTML='<option value="">\u2014 search the stock catalogue \u2014</option>'
      +rows.map(x=>`<option value="${esc(x.id)}">${esc(x.code+(x.desc?' \u2014 '+x.desc:''))}</option>`).join('');
    TX.pick.scan(document.getElementById('om-view-tktdetail'));
    msg.textContent=rows.length+' item'+(rows.length===1?'':'s')+' \u00b7 type a code or a description';
  }).catch((e)=>{
    msg.innerHTML='<span class="om-err">The stock catalogue could not be read: '+esc(TX.errorText(e))+'</span>';
  });
}

async function omTktRequestSpares(id){
  if(!omTktSpares.length) return;
  const rec=omTktData.find(r=>r.id===id); if(!rec)return;
  const msg=document.getElementById('om-tktsparemsg');
  const btn=document.getElementById('om-tktspareadd');
  if(btn){ btn.disabled=true; btn.textContent='Saving\u2026'; }
  const problems=[], saved=[];
  for(const line of omTktSpares){
    try{
      await spareCreate({
        [TKS.ticket]:[id],
        [TKS.code]:line.code, [TKS.desc]:line.desc, [TKS.unit]:line.unit,
        [TKS.srcId]:line.id, [TKS.qtyReq]:line.qty, [TKS.status]:'Requested',
      });
      saved.push(line);
    }catch(e){ problems.push(line.code+': '+e.message); }
  }
  if(saved.length){
    try{
      await omPost(OM_T.ACT,{
        [OM_F.AL_NOTE]:'Spares requested (no visit booked yet):\n'
          +saved.map(l=>l.qty+' \u00d7 '+l.code+(l.desc?' ('+l.desc+')':'')).join('\n'),
        [OM_F.AL_JC]:[].concat(rec.fields[TK.jc]||[]),
        [OM_F.AL_TICKET]:[id],
        [OM_F.AL_TYPE]:'Spares Requested',
      });
    }catch(e){ problems.push('the activity entry: '+e.message); }
    // A closed ticket is not reopened by asking for a part; anything still live is now waiting.
    if(!TKT_TERMINAL.includes(omFstr(rec.fields,TK.status)||'New')){
      try{
        const r=await omMoveTicket(rec,'Awaiting Spares','parts were requested');
        if(r.logError) problems.push('the status entry: '+r.logError);
      }catch(e){ problems.push('the ticket status: '+e.message); }
    }
  }
  omTktSpares=[];
  if(problems.length) toast('Saved what it could. These did not: '+problems.join('; '),'bad');
  else toast(saved.length+' spare'+(saved.length===1?'':'s')+' requested','ok');
  omUpdateTktBadge();
  omOpenTicket(id);
}

// ── attaching a job card that was never recorded ───────────────────────────
//
// The form that raised the migrated tickets asked for a job card and then did not save it, so
// six of them arrived with the link empty. Rather than a one-off script, the screen can do it:
// a ticket that loses its job card for any reason is fixable in the app.

async function omTktAttachJc(id){
  const sel=document.getElementById('om-tktjcsel');
  const jcId=sel?sel.value:'';
  const msg=document.getElementById('om-tktjcmsg');
  if(!jcId){ if(msg) msg.innerHTML='<div class="om-err">\u26a0 Choose a job card first</div>'; return; }
  if(!omTktData.find(r=>r.id===id))return;
  if(msg) msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Attaching\u2026</div>';
  try{
    await omTktLinkJc(id,jcId);
    omOpenTicket(id);
  }catch(e){
    if(msg) msg.innerHTML='<div class="om-err">\u2715 '+esc(e.message)+'</div>';
  }
}

/**
 * Link a job card to a ticket that has none. A ticket may be raised against a client alone and
 * get its job card only when somebody has to go to site, so this is a normal step, not a repair.
 * Throws if the link is not saved; a log entry or form that fails after it is only reported.
 * jcRef is passed when the job card is too new to be in omJcData yet.
 */
async function omTktLinkJc(id,jcId,jcRef){
  const rec=omTktData.find(r=>r.id===id); if(!rec) throw new Error('That ticket is not loaded');
  const jc=omJcData.find(r=>r.id===jcId);
  const patch={[TK.jc]:[jcId]};
  // The client comes with it, unless the ticket already names one.
  const cli=jc?omLinkIds(jc.fields[OM_F.JC_CLI]):[];
  if(cli.length && !omLinkIds(rec.fields[TK.client]).length) patch[TK.client]=cli;
  const up=await tktUpdate(id,patch);
  if(up) Object.assign(rec.fields,up.fields);
  try{
    await omPost(OM_T.ACT,{
      [OM_F.AL_NOTE]:'['+(omFstr(rec.fields,TK.ref)||'')+'] Job card attached: '
        +(jcRef||(jc?omFstr(jc.fields,OM_F.JC_REF):jcId)),
      [OM_F.AL_JC]:[jcId],
      [OM_F.AL_TICKET]:[id],
      [OM_F.AL_TYPE]:'Comment',
    });
  }catch(e){ toast('Job card attached, but not logged: '+e.message,'bad'); }
  // Its form could not be filed while it had no job card to hang off. Filed now, not
  // downloaded: nobody asked for a printout by attaching a job card.
  if(TX.can('tickets','export')){
    const form=await omAutoForm('tkt',id,{download:false});
    if(form.problem) toast('Job card attached. The ticket form was '+form.problem,'bad');
  }
}

/** Open New Job Card filled in from the ticket; the job card is attached to it once created. */
function omTktNewJc(id){
  const rec=omTktData.find(r=>r.id===id); if(!rec)return;
  const f=rec.fields;
  omGoView('newjc');
  omNjcForTkt=id;
  // Made in the ticket's base: the ticket links to it, and links cannot cross bases.
  const bs=document.getElementById('njc-base'); if(bs) bs.disabled=true;
  const set=(elId,v)=>{const e=document.getElementById(elId); if(e&&v) e.value=v;};
  const tc=omCliByLink(omLinkIds(f[TK.client])[0]), cli=tc?omCliVal(tc):'';
  const cs=document.getElementById('njc-cli');
  if(cs&&cli&&[...cs.options].some(o=>o.value===cli)){ cs.value=cli; if(TX.pick) TX.pick.refresh(cs); omCliPick(); }
  set('njc-title',omFstr(f,TK.subject));
  set('njc-raisedby',omFstr(f,TK.reportedBy));
  set('njc-prevnotes',[omFstr(f,TK.desc),omFstr(f,TK.asset)&&'Asset: '+omFstr(f,TK.asset),
    omFstr(f,TK.errCode)&&'Error code: '+omFstr(f,TK.errCode)].filter(Boolean).join('\n'));
  const msg=document.getElementById('njc-msg');
  if(msg) msg.innerHTML='<div class="om-hint">For ticket <strong>'+esc(omFstr(f,TK.ref))
    +'</strong>: it is attached to that ticket once created.</div>';
}

/** Enough words to be worth reading. "ok" and "." are not an account of anything. */
function omUsableText(v){
  const t=String(v==null?'':v).trim();
  return t.length>=6 && (t.match(/[A-Za-z]/g)||[]).length>=3;
}

/**
 * A note against the ticket, for what was actually done on site.
 *
 * It goes into the same activity log as everything else, so the ticket reads in one column
 * and the report prints it in order with the rest. Typed as Comment, because that is what it
 * is -- a person writing something down, not the app recording a change it made.
 */
async function omTktAddNote(id){
  const rec=omTktData.find(r=>r.id===id); if(!rec)return;
  const el=document.getElementById('om-tktnote');
  const msg=document.getElementById('om-tktnotemsg');
  const text=(el&&el.value||'').trim();
  if(!omUsableText(text)){
    if(msg) msg.innerHTML='<div class="om-err">\u26a0 Write a line or two before adding it.</div>';
    if(el) el.focus();
    return;
  }
  if(msg) msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Adding\u2026</div>';
  try{
    await omPost(OM_T.ACT,{
      [OM_F.AL_NOTE]:text,
      [OM_F.AL_JC]:[].concat(rec.fields[TK.jc]||[]),
      [OM_F.AL_TICKET]:[id],
      [OM_F.AL_TYPE]:'Comment',
    });
    if(el) el.value='';
    omOpenTicket(id);
  }catch(e){
    if(msg) msg.innerHTML='<div class="om-err">\u2715 '+esc(e.message)+'</div>';
  }
}

/**
 * The Resolution field with one more account of the work added to it.
 *
 * WHY IT ADDS RATHER THAN REPLACES. The box is emptied once its text is saved, so the next
 * thing typed there is the next thing that was done, not a corrected copy of the last. Writing
 * it over the field would drop the earlier work from the report while the activity log still
 * showed it.
 */
function omResolutionWith(saved,text){
  const was=String(saved==null?'':saved).trim();
  return was?was+'\n\n'+text:text;
}

/**
 * Put what was done in the ticket's activity, so it reads in order with everything else.
 * Failing to write it is reported by the caller; the Resolution field is already saved.
 */
async function omLogResolution(rec,text){
  await omPost(OM_T.ACT,{
    [OM_F.AL_NOTE]:'What was done: '+text,
    [OM_F.AL_JC]:[].concat(rec.fields[TK.jc]||[]),
    [OM_F.AL_TICKET]:[rec.id],
    [OM_F.AL_TYPE]:'Comment',
  });
}

/**
 * Save what fixed it, without closing the ticket.
 *
 * It is added to the Resolution field (which the report prints) AND written to the activity
 * log, then the box is emptied: once saved, it is in the Activity, and leaving it in the box
 * read as though it had not been.
 */
async function omTktSaveResolution(id){
  const rec=omTktData.find(r=>r.id===id); if(!rec)return;
  const el=document.getElementById('om-tktres');
  const msg=document.getElementById('om-tktresmsg');
  const text=(el&&el.value||'').trim();
  if(!omUsableText(text)){
    if(msg) msg.innerHTML='<div class="om-err">\u26a0 Say what was done \u2014 this is what the report prints.</div>';
    if(el) el.focus();
    return;
  }
  if(msg) msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Saving\u2026</div>';
  try{
    const up=await tktUpdate(id,{[TK.resolution]:omResolutionWith(omFstr(rec.fields,TK.resolution),text)});
    if(up) Object.assign(rec.fields,up.fields);
    try{ await omLogResolution(rec,text); }
    catch(e){ toast('Saved on the ticket, but not written to the activity log: '+e.message,'bad'); }
    omOpenTicket(id);
  }catch(e){
    if(msg) msg.innerHTML='<div class="om-err">\u2715 '+esc(e.message)+'</div>';
  }
}

/** R 1 234.50 -- the way the printed list shows it. */
function omRand(n){
  // Not toLocaleString: en-ZA gives a decimal comma, and the printout (ticketreport.js fmtRand) a point.
  const [whole,cents]=Math.abs(Number(n)).toFixed(2).split('.');
  return (Number(n)<0?'-R ':'R ')+whole.replace(/\B(?=(\d{3})+(?!\d))/g,' ')+'.'+cents;
}

/** Save what a ticket has cost. Empty clears it; anything else must be a rand amount, 0 or more. */
async function omTktSaveCost(id){
  const rec=omTktData.find(r=>r.id===id); if(!rec)return;
  const el=document.getElementById('om-tktcost');
  const msg=document.getElementById('om-tktcostmsg');
  const raw=String((el&&el.value)||'').trim().replace(/\s/g,'').replace(',','.');
  const v=raw===''?null:Number(raw);
  if(v!==null&&(!isFinite(v)||v<0)){
    if(msg) msg.innerHTML='<div class="om-err">⚠ Enter the cost in rand, for example 1250.00 — or leave it empty.</div>';
    if(el) el.focus();
    return;
  }
  const amount=v===null?null:Math.round(v*100)/100;
  if(amount===(rec.fields[TK.cost]==null?null:rec.fields[TK.cost])){
    if(msg) msg.innerHTML='<div class="om-hint">Nothing has changed.</div>';
    return;
  }
  if(msg) msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Saving…</div>';
  try{
    const up=await tktUpdate(id,{[TK.cost]:amount});
    if(up){ Object.assign(rec.fields,up.fields); if(!(TK.cost in up.fields)) delete rec.fields[TK.cost]; }
    if(msg) msg.innerHTML='<div class="om-ok">✓ Saved'+(amount===null?' — cost cleared.':': '+esc(omRand(amount))+'.')+'</div>';
  }catch(e){
    if(msg) msg.innerHTML='<div class="om-err">✕ '+esc(e.message)+'</div>';
  }
}

function omCloseTicket(){omGoView(omPrevView==='tktdetail'?'tickets':omPrevView);}

/**
 * Move a ticket's status, and say so in its activity.
 *
 * Resolved and Closed stamp Closed At. The log entry names both the old and the new status,
 * because "Status Change" on its own tells you nothing six months later.
 */
async function omTktStatus(id,next){
  const rec=omTktData.find(r=>r.id===id); if(!rec)return;
  const msg=document.getElementById('om-tktmsg');
  if((omFstr(rec.fields,TK.status)||'New')===next) return;

  // Resolved and Closed print a Resolution on the report. Without one it prints OUTSTANDING
  // over a ticket somebody has closed, which is worse than useless to whoever reads it next.
  // Cancelled is exempt: a ticket that should never have existed has nothing to resolve.
  let extra=null, logged=null;
  if(['Resolved','Closed'].includes(next)){
    const box=document.getElementById('om-tktres');
    const typed=(box&&box.value||'').trim();
    const saved=omFstr(rec.fields,TK.resolution);
    if(!omUsableText(typed)&&!omUsableText(saved)){
      if(msg) msg.innerHTML='<div class="om-err">\u26a0 Write what was done before closing it '
        +'\u2014 the report prints this.</div>';
      if(box) box.focus();
      return;
    }
    if(omUsableText(typed)){ extra={[TK.resolution]:omResolutionWith(saved,typed)}; logged=typed; }
  }

  // Monitoring needs who and until when, written with the status so the flag never shows a
  // ticket under monitoring by nobody. The server refuses it without them as well.
  let because='changed by hand';
  if(next==='Monitoring'){
    const mon=omTktMonInputs(rec);
    if(mon.problem){
      if(msg) msg.innerHTML='<div class="om-err">\u26a0 '+esc(mon.problem)+'</div>';
      const el=document.getElementById(mon.focus); if(el) el.focus();
      return;
    }
    extra=Object.assign(extra||{},{[TK.monBy]:mon.by,[TK.monEnds]:mon.ends});
    because+='; monitored by '+mon.by+' until '+mon.ends;
  }
  // Ending monitoring early is allowed, but not by a slip of the finger.
  const mon=omTktMon(rec);
  if(mon && !mon.ended && ['Closed','Cancelled'].includes(next)){
    if(!window.confirm((omFstr(rec.fields,TK.ref)||'This ticket')+' is being monitored until '
      +(mon.ends||'an open date')+'. '+next+' it anyway?')) return;
  }

  if(msg) msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Saving\u2026</div>';
  try{
    const r=await omMoveTicket(rec,next,because,extra);
    // What was typed in the box went onto the ticket with the status; it belongs in the
    // activity as well, the same as it would had Save been pressed first.
    if(logged){
      try{ await omLogResolution(rec,logged); }
      catch(e){ r.logError=r.logError||e.message; }
    }
    // What happened to the calendar is not a detail: a visit that was on it is now off it, or
    // marked done, and the person who pressed the button is the one who should hear about it.
    const said=[];
    if(r.visits) said.push('<div class="om-ok">\u2713 Calendar updated: '
      +esc(r.visits.join(', '))+'</div>');
    if(r.visitProblems) said.push('<div class="om-err">\u26a0 The calendar was not fully '
      +'updated: '+esc(r.visitProblems.join('; '))+'</div>');
    if(r.logError){
      if(msg) msg.innerHTML='<div class="om-ok">\u2713 Now '+esc(next)+'</div>'
        +'<div class="om-err">\u26a0 Not written to the activity log: '+esc(r.logError)+'</div>'
        +said.join('');
      omUpdateTktBadge();
      return;
    }
    omUpdateTktBadge();
    omOpenTicket(id);
    // Re-read the node: omOpenTicket rebuilds the detail, so the element `msg` points at is
    // no longer the one on screen.
    const msg2=document.getElementById('om-tktmsg');
    if(said.length && msg2) msg2.innerHTML=said.join('');
    // The calendar is on screen in another tab of the same page; it must not go on showing a
    // visit this just settled.
    if(r.visits){ try{ refreshAllViews(); }catch(e){} }
  }catch(e){
    if(msg) msg.innerHTML='<div class="om-err">\u2715 '+esc(e.message)+'</div>';
  }
}

/**
 * What the Monitoring block holds: typed values first, else what the ticket already carries.
 * @returns {{by:string, ends:string, problem?:string, focus?:string}}
 */
function omTktMonInputs(rec){
  const byBox=document.getElementById('om-tktmonby'), endBox=document.getElementById('om-tktmonends');
  const by=String((byBox&&byBox.value)||omFstr(rec.fields,TK.monBy)||'').trim();
  const ends=String((endBox&&endBox.value)||rec.fields[TK.monEnds]||'').slice(0,10);
  if(!omMonName(by)) return { by, ends, problem:'Say who is doing the monitoring.', focus:'om-tktmonby' };
  if(!/^\d{4}-\d{2}-\d{2}$/.test(ends)) return { by, ends, problem:'Give the date monitoring ends.', focus:'om-tktmonends' };
  if(ends<omSaToday()) return { by, ends, problem:'The end date has already passed \u2014 give one from today on.', focus:'om-tktmonends' };
  return { by, ends };
}

/** Change who is monitoring, or extend the end date, on a ticket already under Monitoring. */
async function omTktSaveMonitoring(id){
  const rec=omTktData.find(r=>r.id===id); if(!rec)return;
  const msg=document.getElementById('om-tktmonmsg');
  const mon=omTktMonInputs(rec);
  if(mon.problem){
    if(msg) msg.innerHTML='<div class="om-err">\u26a0 '+esc(mon.problem)+'</div>';
    const el=document.getElementById(mon.focus); if(el) el.focus();
    return;
  }
  if(mon.by===omFstr(rec.fields,TK.monBy) && mon.ends===String(rec.fields[TK.monEnds]||'').slice(0,10)){
    if(msg) msg.innerHTML='<div class="om-hint">Nothing has changed.</div>';
    return;
  }
  if(msg) msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Saving\u2026</div>';
  try{
    const up=await tktUpdate(rec.id,{[TK.monBy]:mon.by,[TK.monEnds]:mon.ends});
    if(up) Object.assign(rec.fields,up.fields);
    let logError='';
    try{
      await omPost(OM_T.ACT,{
        [OM_F.AL_NOTE]:'['+(omFstr(rec.fields,TK.ref)||'')+'] Monitoring: by '+mon.by+' until '+mon.ends,
        [OM_F.AL_JC]:[].concat(rec.fields[TK.jc]||[]),
        [OM_F.AL_TICKET]:[rec.id],
        [OM_F.AL_TYPE]:'Comment',
      });
    }catch(e){ logError=e.message; }
    omUpdateTktBadge();
    await omOpenTicket(id);
    const m2=document.getElementById('om-tktmonmsg');
    if(m2) m2.innerHTML='<div class="om-ok">\u2713 Monitoring by '+esc(mon.by)+' until '+esc(mon.ends)+'</div>'
      +(logError?'<div class="om-err">\u26a0 Not written to the activity log: '+esc(logError)+'</div>':'');
  }catch(e){
    if(msg) msg.innerHTML='<div class="om-err">\u2715 '+esc(e.message)+'</div>';
  }
}

// ── Detail ──
async function omOpenDetail(id){
  const rec=omJcData.find(r=>r.id===id); if(!rec)return;
  omDetailId=id; omPrevView=omCurrentView;
  const f=rec.fields;
  document.getElementById('om-d-ref').textContent=omFstr(f,OM_F.JC_REF)||id;
  document.getElementById('om-d-title').textContent=omFstr(f,OM_F.JC_TITLE)||'Untitled';
  document.querySelectorAll('.om-view').forEach(v=>v.classList.remove('active'));
  document.getElementById('om-view-detail').classList.add('active');
  document.getElementById('om-d-body').innerHTML='<div class="om-loading"><span class="om-sp"></span>Loading activity log…</div>';
  const actLog=await omLoadActLog(id);
  await omLoadEquip();
  await omLoadFullJc(rec);
  await omLoadCosting(rec);
  omBuildDetail(rec,actLog);
  omStockLoad(rec,rec.id,'');
}

/**
 * The job card list is read with a short field list, which does not include the printed
 * job card's own fields -- so the detail screen opened every one of them blank, however much
 * had been filled in. The record is read whole when it is opened, and kept.
 */
async function omLoadFullJc(rec){
  try{
    const r=await TX.get(SCHED_BASE,'job_cards',rec.id,{params:{returnFieldsByFieldId:true}});
    const full=(r.records||[])[0];
    if(full&&full.id===rec.id&&full.fields) Object.assign(rec.fields,full.fields);
  }catch(e){ /* the list's fields are still there; the form shows what it has */ }
}


// ── The paper job card's own fields ───────────────────────────────────────────────────────
//
// Every line on TAGEX JOB CARD TEMPLATE SEP2026.docx that the table did not already answer.
// Created by scripts/provision-jobcard-template.js; read and written by id like everything
// else here, so a field renamed in Airtable does not silently stop saving.
const JCF = {
  JC_DDEC:'fldbNh4XNJSowGUWr', JC_DDECBY:'fldRvhC67t2wdRwgF', JC_DDECDT:'fld0UbmgpEygcokIl',
  JC_ENTITY:'fldLaKUHydb1ig8ie', JC_RAISEDBY:'fld1SZTKrfnJlyg65',
  JC_ACTIONS:'fldS7W92nxn106Vu9', JC_ACTOTHER:'fldBI866V7seEgYtK',
  JC_OPCLASS:'fldHBL64nn0DFhQbF',
  JC_PREVNOTES:'fldcwXuk2jxEcWb8G', JC_GENNOTES:'fldRiDATI9r7MkQHs',
  JC_PRESCOPE:'fldtBfKYyJ1Cfmqgv', JC_ACTSCOPE:'fldg0BlmuHRNY0BK2',
  JC_INSPBY:'flduLbQNH2M2pTcK5', JC_INSPDT:'flda9ZALcgTXd3GBe', JC_INSPCONF:'fld1l2ZbuenAsC2m3',
  JC_QUOTES:'fldFmxBQ3mXE3OuM8', JC_TECH:'fldCbH4HWJXRjrgsN',
  JC_VISITDT:'fldc21yNC3d7hll9Q', JC_INSTALLDT:'fldM4c9HuOYNVPvfF', JC_DELAY:'fldqJEFdLtCMG1d4N',
  JC_REQBY:'fldYj77yjMYkYnqJ5', JC_REQDT:'fldyysb1e739yjgU7',
  JC_PROCBY:'fldahhN87o28GGA0F', JC_PROCDT:'fldKsmjltdKuBlhNF',
  JC_OPSBY:'fldsAHZQBzAKXqjQt', JC_OPSDT:'fldvngkuTGM44o351',
  JC_FINBY:'fldrETdZX2XI7xErn', JC_FINDT:'fldaBfDscCnVY4TAV',
  JC_FINALBY:'fldijAJzDhvKBvRl1', JC_FINALDT:'fldl1teMwvoEChUUz',
  JC_CANAME:'fldJolRSnhxiQfIm5', JC_CACOMP:'fldH09tgqhcZY4OG7',
  JC_CACONT:'fldhjSYu1nKaHJ0ph', JC_CAEMAIL:'fldMI1jqJl9PdJM7J', JC_CADATE:'fldH4Kf8VIkG7coLt',
};

// The option lists the paper offers, and the order it offers them in.
const JC_ENTITIES = ['Tagex Energy','Solax Energy','PPA','Alpine','Direct Purchase'];
const JC_ACTIONS_LIST = ['Site Inspection','Installation','Maintenance','Decommissioning',
  'Testing & Commissioning','Warranty Work','Stock / Asset Allocation','Other'];
const JC_OPCLASSES = ['Standard Operational Activity','Emergency / Critical Response'];
const JC_INSP_CONFIRMS = ['Structural Integrity Visually Confirmed',
  'Electrical Infrastructure Verified','Access & Safety Clearance Confirmed',
  'Client Requirements Confirmed','Photographic Evidence Attached'];
const JC_DECISIONS = ['Approved','Denied','Completed'];

/**
 * The detail screen's editable job card fields, grouped as the paper groups them.
 *
 * One list, used to draw the form AND to read it back, so a field cannot be shown and then
 * quietly not saved -- which is what happens when markup and a save function are written twice.
 */
function jcDetailSections(){
  return [
    ['Approval', [
      ['Director decision', JCF.JC_DDEC, 'select', JC_DECISIONS],
      ['Signed by', JCF.JC_DDECBY, 'text'],
      ['Date', JCF.JC_DDECDT, 'date'],
    ]],
    ['Job Card Details', [
      ['Region', OM_F.JC_REGION, 'select', JC_REGIONS],
      ['Entity name', JCF.JC_ENTITY, 'select', JC_ENTITIES],
      ['Ticket raised by', JCF.JC_RAISEDBY, 'text'],
      ['Operational classification', JCF.JC_OPCLASS, 'select', JC_OPCLASSES],
      ['Suggested site actions', JCF.JC_ACTIONS, 'multi', JC_ACTIONS_LIST],
      ['Other action', JCF.JC_ACTOTHER, 'text'],
    ]],
    ['Notes and Scope', [
      ['Pre-visit notes', JCF.JC_PREVNOTES, 'long'],
      ['General notes', JCF.JC_GENNOTES, 'long'],
      ['Pre-site visit \u2014 scope of work', JCF.JC_PRESCOPE, 'long'],
      ['Actual site visit \u2014 scope of work', JCF.JC_ACTSCOPE, 'long'],
    ]],
    ['On-Site Inspection', [
      ['Conducted by', JCF.JC_INSPBY, 'text'],
      ['Date of inspection', JCF.JC_INSPDT, 'date'],
      ['Confirmations', JCF.JC_INSPCONF, 'multi', JC_INSP_CONFIRMS],
    ]],
    ['Responsible Personnel & Timeline', [
      ['Technician / installer', JCF.JC_TECH, 'text'],
      ['Site visit date', JCF.JC_VISITDT, 'date'],
      ['Actual installation date', JCF.JC_INSTALLDT, 'date'],
      ['Delay explanation', JCF.JC_DELAY, 'long'],
    ]],
    ['Signatures for Approvals', [
      ['Requested by', JCF.JC_REQBY, 'text'], ['Requested on', JCF.JC_REQDT, 'date'],
      ['Procurement', JCF.JC_PROCBY, 'text'], ['Procurement on', JCF.JC_PROCDT, 'date'],
      ['Operational / executive', JCF.JC_OPSBY, 'text'], ['Operational on', JCF.JC_OPSDT, 'date'],
      ['Financial oversight', JCF.JC_FINBY, 'text'], ['Financial on', JCF.JC_FINDT, 'date'],
      ['Final completion', JCF.JC_FINALBY, 'text'], ['Final on', JCF.JC_FINALDT, 'date'],
    ]],
    ['Client Acceptance of Terms', [
      ['Client name', JCF.JC_CANAME, 'text'],
      ['Company', JCF.JC_CACOMP, 'text'],
      ['Contact number', JCF.JC_CACONT, 'text'],
      ['Email address', JCF.JC_CAEMAIL, 'text'],
      ['Accepted on', JCF.JC_CADATE, 'date'],
    ]],
  ];
}

/** One editable control, wired to save itself. */
function jcControl(id, label, fid, kind, options, value, how){
  const fn = (how && how.act) || 'omJcSet';
  const off = how && how.readOnly ? ' disabled' : '';
  const act = `data-on="change" data-act="${fn}" data-a1="${id}" data-a2="${fid}" data-a3="@val"${off}`;
  if(kind==='num'||kind==='money'){
    const v=(typeof value==='number'&&isFinite(value))?value:'';
    return `<input type="number" step="${kind==='money'?'0.01':'any'}" min="0" inputmode="decimal"`
      + ` value="${v}" ${act} placeholder="${kind==='money'?'R':'\u2014'}">`;
  }
  if(kind==='select'){
    const opts=(value&&!(options||[]).includes(value))?(options||[]).concat([value]):(options||[]);
    return `<select ${act}><option value="">\u2014</option>`
      + opts.map(o=>`<option ${o===value?'selected':''}>${esc(o)}</option>`).join('')
      + '</select>';
  }
  if(kind==='long'){
    return `<textarea rows="3" ${act} placeholder="\u2014">${esc(value||'')}</textarea>`;
  }
  if(kind==='show'){
    return `<div class="om-jcshow">${value||'\u2014'}</div>`;
  }
  if(kind==='date'){
    return `<input type="date" value="${esc(value||'')}" ${act}>`;
  }
  if(kind==='check'){
    return `<label class="om-jcchk"><input type="checkbox" ${value?'checked':''}${off}`
      + ` data-on="change" data-act="${fn}" data-a1="${id}" data-a2="${fid}" data-a3="@checked">`
      + `<span>${esc(label)}</span></label>`;
  }
  if(kind==='multi'){
    const on=[].concat(value||[]).map(String);
    return '<div class="om-jcmulti">'+(options||[]).map(o=>
      `<label><input type="checkbox" ${on.indexOf(o)>=0?'checked':''}`
      + ` data-on="change" data-act="omJcMulti" data-a1="${id}" data-a2="${fid}" data-a3="${esc(o)}">`
      + `<span>${esc(o)}</span></label>`).join('')+'</div>';
  }
  return `<input type="text" value="${esc(value||'')}" ${act} placeholder="\u2014">`;
}

/** The whole editable block, or nothing at all for a role that may not edit job cards. */
function jcDetailForm(rec){
  if(!TX.can('job_cards','edit')) return '';
  const f=rec.fields, id=rec.id;
  return '<div class="om-slbl" style="margin-top:14px">Job Card \u2014 as printed</div>'
    + '<div class="om-hint">These are the fields on the printed job card. Each one saves as you '
    + 'leave it.</div>'
    + jcDetailSections().map(([title, rows]) => '<div class="om-fcard"><div class="om-fttl">'
      + esc(title)+'</div>'
      + rows.map(([label, fid, kind, options]) => kind==='check'
        ? `<div class="om-fld">${jcControl(id,label,fid,kind,options,f[fid])}</div>`
        : `<div class="om-fld"><label>${esc(label)}</label>`
          + jcControl(id,label,fid,kind,options,omFstr(f,fid)||f[fid])+'</div>').join('')
      + '</div>').join('')
    + '<div id="om-jcsetmsg"></div>';
}

// ── Stock, Material & Logistics Allocation ───────────────────────────────────────────────
//
// TAGEX JOB CARD TEMPLATE OCT2026.docx, as the printed form draws it (api/_lib/jobcardform.js,
// LOGISTICS and COST_ROWS). None of it is on the job card: it is the job card's Costing record.
// Costing was in O&M before RES was copied from it, so these ids are the same in both bases.
// Costing is a financial module -- Technician and Warehouse have no access -- so the block is
// drawn only for a role that may view costing, and editable only for one that may edit it.
const CF = {
  JC:'fldHWIVXfl3dF7kpo',
  TRAVEL:'fldBb6QGEOTzG8oqc', FUEL:'fldje3BfZWeDVNfJo', INCL:'fldv08q2OEP3yoOJ1',
  VEHICLE:'fldLA3EiDwfSOYw5P', DIST:'fldfAfYxUNhhHTset', TOTKM:'fldtuluPcmGzIq5kl',
  DRIVER:'fldrCNEaLuIMBtfuZ', TOLLREQ:'fldIoj5xpYQKWSqqN', TOLL:'fldqH91OKYVQzP425',
  TRIP1:'fld99zcVddJbbxxeA', TRIP2:'fldztzyJHljZQnarK', TRIP3:'fldmFTNNXQFpOJl2N',
  TRAVEL_OK:'fldqJ8wY5fAUPyNNz',
  ACC:'fldrTruV0I1g67SpI', ACC_WHERE:'fldaTudGhisguZlkn', ACC_PPL:'fldRDfj0WcbtABqNQ',
  ACC_FROM:'fldc9kc33HXErVBnQ', ACC_TO:'fldfiqCNdKn2DDY8y', ACC_NIGHTS:'fldvHf35C9ONQCkOn',
  ACC_RATE:'flduiGY27ciO7zI4l', ACC_OK:'fldnvdopoUX7A8PGB',
  LAB:'fldPCvQfk0ICwOnxo', LAB_WHERE:'fldvnkhcFBTFfY5fC', LAB_DAYS:'fldYkOMUrsSXmpgP5',
  LAB_STAFF:'fldjBYMaMjpHCflvg', LAB_RATE:'flddrUigTSyIIDckK', LAB_OK:'fldUZjguLYsEdB8Qh',
  RENT:'fldnBIJ70ylIZC89n', RENT_WHERE:'fldu8p3DA24ey92EV', RENT_EQ:'fldupVyLFGSNhTIiV',
  RENT_DAYS:'fldi6YM1I7q0ChiBt', RENT_FIXED:'fldxS8WgVHVnyG4am', RENT_RATE:'fldOwnoEGle2hHnJu',
  RENT_OK:'fld48cjdbSe4bjAxv',
};
// Summary of Costs, in the paper's order: label, category total, Warehouse, Supplier.
// "Consumables" is Material Cost and "Unforseen items" is Other Cost, as on the printed form.
const COST_GRID = [
  ['Capital Goods',    'fldOzSSoXM91ftp0s', 'fldDkkhY53mnFjAkb', 'fld3JXH5fgnjmsMQb'],
  ['DC Equipment',     'fldOgBn0q2dZEOkGu', 'fld53LsWGSPAHLpGD', 'fld06BiGhaKApQAeQ'],
  ['AC Equipment',     'fldnXl9XUbmxMPIFP', 'fldXkrsCclFxXNPuQ', 'fldCEgbcHtRJmy7EA'],
  ['Consumables',      'fldUFWMkq8bjYr9O3', 'fldCrN0eHxL4yGB0r', 'fldQFbMQcxM6ijc0T'],
  ['Travelling',       'fldqOF81KYF03trsB', 'fldiye5HXqlHcUVOQ', 'fldawCVTNJ5r3oDQ9'],
  ['Accommodation',    'fldTYwFSJgjOvVJvI', 'fldoIbyEjN8fSkYfK', 'fldPMspUYBAeHnysI'],
  ['Labour',           'fldxmwuffbIMDhBvj', 'fldyRi8gTHwcbU0vK', 'fldWT2xNGX8D0DtlF'],
  ['Equipment Rental', 'fldXCz5D4ie6xPVAF', 'fldDMZG8LPNxYyQgS', 'fldXLlagfzNKVmuZW'],
  ['Unforseen items',  'fld8YDUTrvI2dbISe', 'fldqDHykUQwqNCjPp', 'fldGh5A01hJPoaQqv'],
];
const COST_TOTAL = (label) => COST_GRID.find((r) => r[0] === label)[1];

/**
 * The four logistics blocks, line for line as the paper has them: name, its "Required" box,
 * its rows, the total it carries (a Summary of Costs category) and its management approval.
 * One list, used to draw the block and to know which fields are numbers when saving.
 */
function jcLogisticsBlocks(){
  return [
    ['Transportation Details', CF.TRAVEL, 'Travel required', [
      ['Fuel cost inclusive wear & tear (R/km)', CF.INCL, 'money'],
      ['Fuel only (R/km)', CF.FUEL, 'money'],
      ['Vehicle allocation', CF.VEHICLE, 'text'],
      ['Distance to site (km)', CF.DIST, 'num'],
      ['Total km', CF.TOTKM, 'num'],
      ['Driver name', CF.DRIVER, 'text'],
      ['Toll fees', CF.TOLLREQ, 'check'],
      ['Toll fees (R)', CF.TOLL, 'money'],
      ['Site visit km', CF.TRIP1, 'num', 'trip'],
      ['Trip 2 km', CF.TRIP2, 'num', 'trip'],
      ['Trip 3 km', CF.TRIP3, 'num', 'trip'],
    ], COST_TOTAL('Travelling'), 'Total travel cost (R)', CF.TRAVEL_OK],
    ['Accommodation Details', CF.ACC, 'Accommodation required', [
      ['Location / establishment name', CF.ACC_WHERE, 'text'],
      ['Number of personnel', CF.ACC_PPL, 'num'],
      ['From date', CF.ACC_FROM, 'date'],
      ['To date', CF.ACC_TO, 'date'],
      ['Number of nights', CF.ACC_NIGHTS, 'num'],
      ['Cost per night (R)', CF.ACC_RATE, 'money'],
    ], COST_TOTAL('Accommodation'), 'Total accommodation cost (R)', CF.ACC_OK],
    ['Labour Details', CF.LAB, 'Labour required', [
      ['Location / establishment name', CF.LAB_WHERE, 'text'],
      ['Number of days', CF.LAB_DAYS, 'num'],
      ['Staff names', CF.LAB_STAFF, 'long'],
      ['Cost per day (R)', CF.LAB_RATE, 'money'],
    ], COST_TOTAL('Labour'), 'Total cost (R)', CF.LAB_OK],
    ['Rental Details', CF.RENT, 'Rental required', [
      ['Location / establishment name', CF.RENT_WHERE, 'text'],
      ['Equipment (attached quotes)', CF.RENT_EQ, 'text'],
      ['Number of days', CF.RENT_DAYS, 'num'],
      ['Fixed cost (R)', CF.RENT_FIXED, 'money'],
      ['Cost per day (R)', CF.RENT_RATE, 'money'],
    ], COST_TOTAL('Equipment Rental'), 'Total cost (R)', CF.RENT_OK],
  ];
}

/** Every Costing field the screen saves as a number rather than as the text an input gives. */
function jcCostNumeric(){
  const out = new Set();
  jcLogisticsBlocks().forEach(([, , , rows, total]) => {
    out.add(total);
    rows.forEach(([, fid, kind]) => { if(kind==='num'||kind==='money') out.add(fid); });
  });
  COST_GRID.forEach(([, t, w, sp]) => { out.add(t); out.add(w); out.add(sp); });
  return out;
}

// { jcId, rec, error, many } for the job card on screen; rec is null when it has no Costing.
let omJcCost = null;

async function omLoadCosting(rec){
  omJcCost = null;
  if(!TX.can('costing','view')) return;
  const ids = [].concat(rec.fields[OM_F.JC_COST]||[]).map((x) => (x&&x.id)||x).filter(Boolean);
  omJcCost = { jcId: rec.id, rec: null, error: '', many: ids.length > 1 };
  if(!ids.length) return;
  try{
    const r = await TX.get(SCHED_BASE,'costing',ids[0],{params:{returnFieldsByFieldId:true}});
    omJcCost.rec = (r.records||[])[0] || null;
  }catch(e){ omJcCost.error = TX.errorText(e); }
}

const jcNum = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
const jcRand = (n) => 'R ' + Number(n).toLocaleString('en-ZA', { minimumFractionDigits:2, maximumFractionDigits:2 });

/** The per-km rate a trip is costed at: the inclusive rate, else fuel only -- as printed. */
function jcKmRate(c){
  const incl = jcNum(c[CF.INCL]);
  return incl !== null ? incl : jcNum(c[CF.FUEL]);
}

/** This job card's site visits that carry kilometres, oldest first. Cancelled ones do not count. */
function jcLoggedTrips(jcId){
  return (DATA.visits||[]).map(normVisit)
    .filter((v) => v.jcIds.includes(jcId) && v.status !== 'Cancelled' && v.km !== null)
    .sort((a, b) => String(a.start||'').localeCompare(String(b.start||'')));
}

/**
 * The Summary of Costs row: a category's own total where it has one, otherwise Warehouse plus
 * Supplier -- the rule the printed form uses, so the screen and the paper agree.
 */
function jcCostRow(c, t, w, sp){
  const own = jcNum(c[t]), wh = jcNum(c[w]), su = jcNum(c[sp]);
  const total = own !== null ? own : ((wh !== null || su !== null) ? (wh||0) + (su||0) : null);
  return { wh, su, total };
}

function jcLogisticsHtml(rec){
  if(!omJcCost || omJcCost.jcId !== rec.id) return '';
  const can = TX.can('costing','edit');
  const head = '<div class="om-slbl" style="margin-top:14px">Stock, Material &amp; Logistics Allocation</div>';
  if(omJcCost.error){
    return head + '<div class="om-err">\u2715 The costing could not be read: '+esc(omJcCost.error)+'</div>';
  }
  const c = omJcCost.rec ? omJcCost.rec.fields : null;
  const f = rec.fields;
  const bom = [].concat(f['fldDxORruB9P2KwXu']||[]).length;
  const warehouse = !!c && COST_GRID.some(([, , w]) => (jcNum(c[w])||0) !== 0);
  const attached = '<div class="om-fcard"><div class="om-fttl">Attached</div>'
    + '<div class="om-fld">'+jcControl(rec.id,'BOM attached',null,'show',null,
        (bom ? '\u2611 BOM attached ('+bom+' BOM sheet'+(bom===1?'':'s')+')' : '\u2610 No BOM attached'))+'</div>'
    + (TX.can('job_cards','edit')
      ? '<div class="om-fld">'+jcControl(rec.id,'Supplier quotes attached',JCF.JC_QUOTES,'check',null,f[JCF.JC_QUOTES])+'</div>'
      : '<div class="om-fld">'+jcControl(rec.id,'',null,'show',null,(f[JCF.JC_QUOTES]?'\u2611':'\u2610')+' Supplier quotes attached')+'</div>')
    + '<div class="om-fld">'+jcControl(rec.id,'',null,'show',null,
        (warehouse?'\u2611':'\u2610')+' Warehouse costing attached'
        + ' <span class="om-hint">(any Warehouse figure in the Summary of Costs)</span>')+'</div>'
    + '</div>';
  if(!c){
    return head + attached
      + '<div class="om-fcard"><div class="om-hint">This job card has no costing yet, so there are no '
      + 'travel, accommodation, labour or rental details.</div>'
      + (TX.can('costing','create')
        ? '<button class="om-act" data-act="omCostStart" data-a1="'+rec.id+'">+ Start costing for this job card</button>' : '')
      + '</div><div id="om-costmsg"></div>';
  }
  const cid = omJcCost.rec.id;
  const how = { act:'omCostSet', readOnly: !can };
  const field = (label, fid, kind, val) => kind==='check'
    ? '<div class="om-fld">'+jcControl(cid,label,fid,kind,null,val,how)+'</div>'
    : '<div class="om-fld"><label>'+esc(label)+'</label>'+jcControl(cid,label,fid,kind,null,val,how)+'</div>';
  const rate = jcKmRate(c);

  const blocks = jcLogisticsBlocks().map(([name, req, reqLabel, rows, total, totalLabel, ok]) => {
    let extra = '';
    if(name === 'Transportation Details'){
      const trips = jcLoggedTrips(rec.id);
      const sum = trips.reduce((a, v) => a + v.km, 0);
      const tripCost = [CF.TRIP1,CF.TRIP2,CF.TRIP3].reduce((a, k) => a + (jcNum(c[k])||0), 0) * (rate||0);
      const toll = c[CF.TOLLREQ] ? (jcNum(c[CF.TOLL])||0) : 0;
      extra = '<div class="om-jctrips"><div class="om-hint">Kilometres logged on this job card\u2019s site visits:</div>'
        + (trips.length
          ? '<table class="om-jctbl"><tr><th>Date</th><th>Visit</th><th>Km</th></tr>'
            + trips.map((v) => '<tr><td>'+esc(v.start?String(v.start).slice(0,10):'\u2014')+'</td><td>'
              + esc(v.subject||v.visitId||'')+'</td><td>'+esc(String(v.km))+'</td></tr>').join('')
            + '<tr class="om-jctot"><td></td><td>Total</td><td>'+esc(String(Math.round(sum*10)/10))+'</td></tr></table>'
            + (can ? '<button class="om-act" data-act="omCostTrips" data-a1="'+rec.id+'">Use these for the trips and total km</button>'
              + (trips.length > 3 ? '<div class="om-hint">The paper has three trips; the first three are used and Total km counts every one.</div>' : '')
              : '')
          : '<div class="om-hint">None yet \u2014 km is entered on each site visit.</div>')
        + '</div>'
        + '<div class="om-hint">Trips at '+(rate!==null?jcRand(rate)+'/km':'no rate yet')
        + (toll ? ', plus tolls,' : '')+' come to <b>'+jcRand(tripCost + toll)+'</b>.</div>';
    }
    return '<div class="om-fcard"><div class="om-fttl">'+esc(name)+'</div>'
      + field(reqLabel, req, 'check', c[req])
      + rows.map(([label, fid, kind, isTrip]) => {
        const html = field(label, fid, kind, kind==='num'||kind==='money'||kind==='check' ? c[fid] : (c[fid]||''));
        if(!isTrip) return html;
        const km = jcNum(c[fid]);
        const cost = km!==null && rate!==null ? jcRand(km*rate) : '\u2014';
        return html.replace(/<\/div>$/, '<div class="om-hint">'+esc(label.replace(' km',''))+' cost: '+cost+'</div></div>');
      }).join('')
      + extra
      + field(totalLabel, total, 'money', c[total])
      + field('Approved by management', ok, 'check', c[ok])
      + '</div>';
  }).join('');

  const sums = { wh:0, su:0, total:0 };
  const cell = (fid, v) => can
    ? '<td><input type="number" step="0.01" min="0" inputmode="decimal" value="'+(v!==null&&v!==undefined?v:'')+'"'
      + ' data-on="change" data-act="omCostSet" data-a1="'+cid+'" data-a2="'+fid+'" data-a3="@val" placeholder="R"></td>'
    : '<td>'+(v!==null&&v!==undefined?jcRand(v):'')+'</td>';
  const grid = '<div class="om-fcard"><div class="om-fttl">Summary of Costs</div>'
    + '<div class="om-jcgridw"><table class="om-jctbl om-jcgrid"><tr><th>Cost description</th><th>Warehouse</th><th>Supplier</th><th>Total cost</th></tr>'
    + COST_GRID.map(([label, t, w, sp]) => {
      const r = jcCostRow(c, t, w, sp);
      sums.wh += r.wh||0; sums.su += r.su||0; sums.total += r.total||0;
      return '<tr><td>'+esc(label)+'</td>'+cell(w, c[w])+cell(sp, c[sp])+cell(t, c[t])+'</tr>';
    }).join('')
    + '<tr class="om-jctot"><td>TOTAL COST</td><td>'+jcRand(sums.wh)+'</td><td>'+jcRand(sums.su)+'</td><td>'+jcRand(sums.total)+'</td></tr>'
    + '</table></div><div class="om-hint">A row with no total of its own counts Warehouse plus Supplier, as the printed job card does. '
    + 'Unforseen costs are the Unforseen items row.</div></div>';

  return head + attached + blocks + grid
    + (omJcCost.many ? '<div class="om-hint">This job card has more than one costing record; the first is shown.</div>' : '')
    + '<div id="om-costmsg"></div>';
}

function omRedrawLogistics(){
  const box = document.getElementById('om-jclog');
  const rec = omJcData.find((r) => omJcCost && r.id === omJcCost.jcId);
  if(box && rec) box.innerHTML = jcLogisticsHtml(rec);
}

/**
 * Save one Costing field. Numbers go as numbers -- an input hands over text, and Airtable
 * refuses "12" for a number field. What came back is kept, not what was sent.
 */
async function omCostSet(costId, fid, value){
  const msg = () => document.getElementById('om-costmsg');
  if(!omJcCost || !omJcCost.rec || omJcCost.rec.id !== costId) return;
  let v = (value===''||value===undefined) ? null : value;
  if(v !== null && jcCostNumeric().has(fid)){
    v = Number(v);
    if(!isFinite(v) || v < 0){
      if(msg()) msg().innerHTML = '<div class="om-err">\u2715 Not saved: that is not a number.</div>';
      return;
    }
  }
  try{
    const up = await omPatch(OM_T.COST, costId, { [fid]: v });
    if(up && up.fields) omJcCost.rec.fields[fid] = up.fields[fid];
    else omJcCost.rec.fields[fid] = v;
    omRedrawLogistics();
    if(msg()) msg().innerHTML = '<div class="om-ok">\u2713 Saved.</div>';
  }catch(e){
    if(msg()) msg().innerHTML = '<div class="om-err">\u2715 Not saved: '+esc(TX.errorText(e))+'</div>';
  }
}

/** Copy the km logged on the site visits into the paper's three trips and its total. */
async function omCostTrips(jcId){
  if(!omJcCost || !omJcCost.rec || omJcCost.jcId !== jcId) return;
  const trips = jcLoggedTrips(jcId);
  if(!trips.length) return;
  const km = (i) => (trips[i] ? trips[i].km : null);
  const fields = { [CF.TRIP1]: km(0), [CF.TRIP2]: km(1), [CF.TRIP3]: km(2),
    [CF.TOTKM]: Math.round(trips.reduce((a, v) => a + v.km, 0) * 10) / 10, [CF.TRAVEL]: true };
  const msg = () => document.getElementById('om-costmsg');
  try{
    const up = await omPatch(OM_T.COST, omJcCost.rec.id, fields);
    Object.keys(fields).forEach((k) => {
      omJcCost.rec.fields[k] = up && up.fields && k in up.fields ? up.fields[k] : fields[k];
    });
    omRedrawLogistics();
    if(msg()) msg().innerHTML = '<div class="om-ok">\u2713 Trips and total km saved.</div>';
  }catch(e){
    if(msg()) msg().innerHTML = '<div class="om-err">\u2715 Not saved: '+esc(TX.errorText(e))+'</div>';
  }
}

/** A job card with no Costing gets one, linked to it, so the block has somewhere to save. */
async function omCostStart(jcId){
  const rec = omJcData.find((r) => r.id === jcId);
  if(!rec || !TX.can('costing','create')) return;
  const msg = () => document.getElementById('om-costmsg');
  try{
    const made = await omPost(OM_T.COST, { [CF.JC]: [jcId] });
    if(!made || !made.id) throw new Error('Airtable did not return the new costing record.');
    rec.fields[OM_F.JC_COST] = [made.id].concat([].concat(rec.fields[OM_F.JC_COST]||[]));
    omJcCost = { jcId, rec: made, error: '', many: false };
    omRedrawLogistics();
  }catch(e){
    if(msg()) msg().innerHTML = '<div class="om-err">\u2715 Costing not started: '+esc(TX.errorText(e))+'</div>';
  }
}

/**
 * Save one field on a job card.
 *
 * Written by id, and the record in the cache is updated with what came back rather than with
 * what was sent -- a select Airtable rejected would otherwise look saved until a reload.
 */
async function omJcSet(id, fid, value){
  const msg=document.getElementById('om-jcsetmsg');
  const rec=omJcData.find(r=>r.id===id);
  const v=(value===''||value===undefined)?null:value;
  try{
    const up=await omPatch(OM_T.JC, id, { [fid]: v });
    if(rec&&up&&up.fields) rec.fields[fid]=up.fields[fid];
    if(msg) msg.innerHTML='<div class="om-ok">\u2713 Saved.</div>';
  }catch(e){
    if(msg) msg.innerHTML='<div class="om-err">\u2715 Not saved: '+esc(TX.errorText(e))+'</div>';
  }
}

/** Add or remove one option of a multi-select, leaving the others alone. */
async function omJcMulti(id, fid, option){
  const rec=omJcData.find(r=>r.id===id);
  const now=[].concat((rec&&rec.fields[fid])||[]).map(x=>(x&&x.name)||x);
  const next=now.indexOf(option)>=0 ? now.filter(x=>x!==option) : now.concat([option]);
  await omJcSet(id, fid, next);
}

function omBuildDetail(rec,actLog){
  const f=rec.fields,id=rec.id;
  const stat=omFstr(f,OM_F.JC_STAT)||'—',pri=omFstr(f,OM_F.JC_PRI)||'Normal';
  const over=omOver(rec),days=f[OM_F.JC_DAYS],cli=omCli(f),resp=omResp(f);
  const prog=f[OM_F.JC_PROG]??0,due=f[OM_F.JC_DUE]||'—',iss=f[OM_F.JC_ISS]||'—';
  const hold=omFstr(f,OM_F.JC_HOLD);
  // Costing is a financial module and Technician / Warehouse have no access to it, so the
  // row is not drawn for them at all — a link count alone would still signal commercial
  // activity they are deliberately kept out of. The server refuses the records regardless.
  const canCost=TX.can('costing','view');
  const aHtml=actLog.length?actLog.map((a,i)=>{
    const ts=new Date(a.createdTime).toLocaleString('en-ZA',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'});
    const typ=a.fields[OM_F.AL_TYPE]?.name||a.fields[OM_F.AL_TYPE]||'';
    const note=(a.fields[OM_F.AL_NOTE]||'').trim().replace(/</g,'&lt;').replace(/>/g,'&gt;')||'(no note)';
    return`<div class="om-tli"><div class="om-tld ${i===0?'g':''}"></div><div class="om-tlt">${ts}${typ?` · <span style="color:var(--accent)">${typ}</span>`:''}</div><div class="om-tltx">${note}</div></div>`;
  }).join(''):'<div style="font-family:monospace;font-size:10px;color:var(--muted2);padding:8px 0;">No activity log entries yet.</div>';
  document.getElementById('om-d-body').innerHTML=`
    <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:12px;">
      <span class="om-sb ${omStCls(stat)}">${stat}</span>
      <span class="om-pb ${omPrCls(pri)}">${pri}</span>
      ${over?`<span class="om-ov">⚠ ${days!=null?Math.round(days)+'d overdue':'OVERDUE'}</span>`:''}
      ${omFstr(f,OM_F.JC_OWNER)?`<span class="om-own">${omFstr(f,OM_F.JC_OWNER)}</span>`:''}
    </div>
    ${omConPanel('jc',rec)}
    <div class="om-acts">
      <button class="om-act go"  data-act="omUpdStat" data-a1="${id}" data-a2="In Progress">▶ In Progress</button>
      <button class="om-act mon" data-act="omUpdStat" data-a1="${id}" data-a2="Monitoring">👁 Monitoring</button>
      <button class="om-act ok"  data-act="omUpdStat" data-a1="${id}" data-a2="Completed">✓ Completed</button>
      <button class="om-act cl"  data-act="omUpdStat" data-a1="${id}" data-a2="Closed">🔒 Close</button>
      <button class="om-act bad" data-act="omLogNote" data-a1="${id}" data-a2="Escalating — urgent attention required" data-a3="Issue Raised">↑ Escalate</button>
      ${TX.can('job_cards','export')?`<button class="om-act" data-act="omJcForm" data-a1="${id}">\ud83d\udcc4 Print job card</button>`:''}
      ${TX.can('job_cards','export')?`<button class="om-act" data-act="omCoverSheet" data-a1="jc" data-a2="${id}">\ud83d\uddc2 Cover sheet</button>`:''}
      ${omStockBtn(id,'')}
    </div>
    <div class="om-df"><label>Client name</label><div style="font-size:13px;">${cli}</div></div>
    <div class="om-df"><label>Project manager</label><div style="font-size:13px;">${resp}</div></div>
    <div class="om-df"><label>Progress — drag to update</label>
      <div style="display:flex;align-items:center;gap:8px;margin-top:4px;">
        <div style="flex:1;"><div class="om-pbw"><div class="om-pbf" id="om-pb-${id}" style="width:${prog}%"></div></div>
          <input type="range" min="0" max="100" step="5" value="${prog}" style="width:100%;accent-color:var(--accent);margin-top:6px;"
            data-on="input" data-act="omProgPreview" data-a1="${id}" data-a2="@val"
              data-on2="change" data-act2="omUpdProg" data-b1="${id}" data-b2="@val">
        </div>
        <span id="om-pv-${id}" style="font-family:monospace;font-size:11px;color:var(--accent);min-width:34px;">${prog}%</span>
      </div>
    </div>
    <div class="om-df"><label>Due Date</label>
      <input type="date" value="${due!=='—'?due:''}" style="background:#0e0f11;border:1px solid var(--line2);border-radius:8px;color:var(--text);font-family:monospace;font-size:12px;padding:7px 10px;width:100%;outline:none;"
        data-on="change" data-act="omUpdDue" data-a1="${id}" data-a2="@val">
    </div>
    <div class="om-df"><label>Actual date of issue</label><div style="font-family:monospace;font-size:11px;">${iss}</div></div>
    ${omRow('Planned start date',    omOpt(f, OM_F.JC_START))}
    ${omRow('Actual completion date', omOpt(f, OM_F.JC_DONE))}
    ${hold ? `<div class="om-df"><label>On hold &mdash; reason</label><div style="font-size:13px;color:#f0c000;font-weight:600;">\u23f8 ${hold}</div></div>` : ''}
    ${omRow('Compliance',     omOpt(f, OM_F.JC_COMPL))}
    ${omRow('Project health', omLight(f, OM_F.JC_HEALTH))}
    ${omRow('SLA',            omLight(f, OM_F.JC_SLA))}
    ${omRow('Documents',      omLinkCount(f, OM_F.JC_DOCS, 'document'))}
    ${omRow('Sign-offs',      omLinkCount(f, OM_F.JC_SIGN, 'sign-off'))}
    ${canCost ? omRow('Costing', omLinkCount(f, OM_F.JC_COST, 'entry')) : ''}
    <div class="om-df"><label>Record ID</label><div style="font-family:monospace;font-size:10px;color:var(--muted2);">${id}</div></div>
    ${jcDetailForm(rec)}
    ${omStockCard('jc',rec,id,'')}
    <div id="om-jclog">${jcLogisticsHtml(rec)}</div>
    <hr style="border-color:var(--line);margin:12px 0;">
    <div class="om-slbl">Activity Log (${actLog.length})</div>
    <div class="om-tl">${aHtml}</div>
    <div class="om-nr">
      <input type="text" id="om-note-in" placeholder="Add a note…" onkeydown="if(event.key==='Enter')omAddNote('${id}')">
      <button class="om-nrsend" data-act="omAddNote" data-a1="${id}">LOG</button>
    </div>`;
}

function omCloseDetail(){omGoView(omPrevView);}

// Resolve an Activity Log entry's linked Job Card → {ref, client}.
// AL_JC returns record IDs (returnFieldsByFieldId) or {id,name} objects — handle both.
function omActJC(a){
  const l=a.fields[OM_F.AL_JC];
  const first=Array.isArray(l)?l[0]:l;
  if(!first) return {ref:'',client:''};
  const rid=(first&&typeof first==='object')?(first.id||''):first;
  const jc=omJcData.find(r=>r.id===rid);
  if(jc) return {ref:omFstr(jc.fields,OM_F.JC_REF)||'', client:omCli(jc.fields)||''};
  return {ref:(first&&typeof first==='object'&&first.name)?first.name:'', client:''};
}
async function omLoadActLog(jcId){
  try{
    const all=await omFetchFiltered(OM_T.ACT);
    return all.filter(r=>{const l=r.fields[OM_F.AL_JC];return Array.isArray(l)?l.includes(jcId):l===jcId;});
  }catch(e){return[];}
}

// ── Writes ──
async function omUpdStat(id,s){
  try{
    await omPatch(OM_T.JC,id,{[OM_F.JC_STAT]:s});
    await omPost(OM_T.ACT,{[OM_F.AL_NOTE]:`Status updated to: ${s}`,[OM_F.AL_JC]:[id],[OM_F.AL_TYPE]:'Status Change'});
    const r=omJcData.find(x=>x.id===id);if(r)r.fields[OM_F.JC_STAT]={name:s};
    toast(`✓ Status → ${s}`,'ok'); omOpenDetail(id);
  }catch(e){toast('✕ '+e.message,'bad');}
}
async function omUpdProg(id,v){
  try{
    await omPatch(OM_T.JC,id,{[OM_F.JC_PROG]:parseInt(v)});
    const r=omJcData.find(x=>x.id===id);if(r)r.fields[OM_F.JC_PROG]=parseInt(v);
    toast(`✓ Progress → ${v}%`,'ok');
  }catch(e){toast('✕ '+e.message,'bad');}
}
async function omUpdDue(id,d){
  if(!d)return;
  try{
    await omPatch(OM_T.JC,id,{[OM_F.JC_DUE]:d});
    const r=omJcData.find(x=>x.id===id);if(r)r.fields[OM_F.JC_DUE]=d;
    toast(`✓ Due → ${d}`,'ok');
  }catch(e){toast('✕ '+e.message,'bad');}
}
async function omLogNote(jcId,note,type='Comment'){
  try{await omPost(OM_T.ACT,{[OM_F.AL_NOTE]:note,[OM_F.AL_JC]:[jcId],[OM_F.AL_TYPE]:type});toast('✓ Logged','ok');omOpenDetail(jcId);}catch(e){toast('✕ '+e.message,'bad');}
}
async function omAddNote(jcId){const el=document.getElementById('om-note-in');const t=el.value.trim();if(!t)return;el.value='';await omLogNote(jcId,t,'Comment');}

// ── New Ticket ──
/** The New Ticket client list. A ticket is raised against a client; the job card is optional. */
function omPopTktCliDropdown(){
  const sel=document.getElementById('om-clisel');
  if(!sel)return;
  const was=sel.value;
  const clients=omPickableClis();
  sel.innerHTML='<option value="">\u2014 Select client \u2014</option>'+clients.map(omCliOption).join('');
  omOfferNewCli(sel);
  if(was&&clients.some(c=>omCliVal(c)===was)) sel.value=was;
  if(TX.pick) TX.pick.refresh(sel);
}
/** A client chosen first narrows the job cards to that client's, and drops one that is not. */
function omTktCliPick(sel){
  const cli=sel.value;
  if(omSelJCId&&cli){
    const jc=omJcData.find(r=>r.id===omSelJCId);
    const mir=(omCliByVal(cli)||{mirrors:[]}).mirrors;
    if(!jc||!omLinkIds(jc.fields[OM_F.JC_CLI]).some(id=>mir.includes(id))){
      omSelJCId='';
      const p=document.getElementById('om-jcprev'); if(p) p.style.display='none';
    }
  }
  omPopJCDropdown();
}
function omPopJCDropdown(){
  omPopTktContract();
  const sel=document.getElementById('om-jcsel');
  if(!sel)return;
  const cliSel=document.getElementById('om-clisel');
  const cli=cliSel?cliSel.value:'';
  // A client's job cards may link to any of its copies in this base.
  const mir=cli?(omCliByVal(cli)||{mirrors:[]}).mirrors:null;
  sel.innerHTML='<option value="">— Select Job Card ('+TX.esc(SCHED_LABEL)+') —</option>';
  [...omJcData].filter(r=>!mir||omLinkIds(r.fields[OM_F.JC_CLI]).some(id=>mir.includes(id))).sort((a,b)=>(b.fields[OM_F.JC_REF]||'').localeCompare(a.fields[OM_F.JC_REF]||'')).forEach(r=>{
    const ref=r.fields[OM_F.JC_REF]||r.id,ttl=omFstr(r.fields,OM_F.JC_TITLE),stat=omFstr(r.fields,OM_F.JC_STAT),cli=omCli(r.fields),own=omFstr(r.fields,OM_F.JC_OWNER);
    const opt=document.createElement('option');
    opt.value=r.id; opt.dataset.ref=ref; opt.dataset.ttl=ttl; opt.dataset.stat=stat; opt.dataset.cli=cli; opt.dataset.own=own;
    const lbl=(cli&&cli!=='—')?cli:ttl;
    opt.textContent=`${ref}${lbl?' — '+lbl.slice(0,40):''}${own?' ['+own+']':''}`;
    sel.appendChild(opt);
  });
  sel.value=omSelJCId||'';
  if(TX.pick) TX.pick.refresh(sel);
}
/** The ticket form's contract: the chosen job card's, else the client's only one. */
function omPopTktContract(){
  const cs=document.getElementById('om-clisel');
  const jc=omSelJCId?omJcData.find(r=>r.id===omSelJCId):null;
  const cli=jc?omJcClient(jc):omCliByVal(cs?cs.value:'');
  omFillContractSel('om-consel',cli,jc?omFstr(jc.fields,OM_F.JC_CONTRACT):'');
}
function omJCPick(sel){
  const opt=sel.options[sel.selectedIndex],prev=document.getElementById('om-jcprev');
  if(opt?.value){
    omSelJCId=opt.value;
    const jc=omJcData.find(r=>r.id===opt.value), cs=document.getElementById('om-clisel');
    const c=jc?omCliByLink(omLinkIds(jc.fields[OM_F.JC_CLI])[0]):null, cli=c?omCliVal(c):'';
    if(cs&&cli&&cs.value!==cli&&[...cs.options].some(o=>o.value===cli)){ cs.value=cli; if(TX.pick) TX.pick.refresh(cs); }
    prev.style.display='block';prev.innerHTML=`<strong style="color:var(--accent)">${opt.dataset.ref||opt.value}</strong><br>${opt.dataset.ttl||''}<br>🏢 ${opt.dataset.cli||'—'}${opt.dataset.own?' · Owner: <span style="color:#a16207">'+opt.dataset.own+'</span>':''}<br>Status: <span style="color:var(--accent)">${opt.dataset.stat||'—'}</span>`;}
  else{omSelJCId='';prev.style.display='none';}
  // A job card brings its contract with it.
  omPopTktContract();
}
// Scoped to its own row. The visit modal has a chip row of its own, and a document-wide
// query cleared the selection on whichever one the user was not looking at.
function omSelPri(el,v){(el.parentElement||document).querySelectorAll('.om-priopt').forEach(o=>o.classList.remove('sel'));el.classList.add('sel');omPriVal=v;}
// How the fault reached us. Mandatory, and a tap target rather than a dropdown because it is
// answered on a phone, often while the caller is still on the line.
function omSelChan(el,v){(el.parentElement||document).querySelectorAll('.om-chanopt').forEach(o=>o.classList.remove('sel'));el.classList.add('sel');omChannel=v;}
/** Reported At defaults to now, in SAST, and stays editable for an after-hours call. */
function omSetReportedNow(){
  const e=document.getElementById('om-reportedat');
  if(e&&!e.value) e.value=isoToLocalInput(new Date().toISOString());
}
function omResetTicketForm(){
  ['om-cat','om-clisel','om-jcsel','om-subj','om-desc','om-rep','om-asset','om-err','om-chandetail']
    .forEach(id=>{const e=document.getElementById(id);if(e)e.value='';});
  const jp=document.getElementById('om-jcprev'); if(jp)jp.style.display='none';
  omSelJCId=''; omPriVal='High'; omChannel='';
  omPopTktCliDropdown(); omPopJCDropdown();   // the job card list un-narrowed again
  document.querySelectorAll('.om-priopt').forEach(o=>o.classList.remove('sel'));
  document.querySelector('.om-priopt.phigh')?.classList.add('sel');
  document.querySelectorAll('.om-chanopt').forEach(o=>o.classList.remove('sel'));
  const ra=document.getElementById('om-reportedat'); if(ra) ra.value='';
  omSetReportedNow();
}
async function omSubmit(){
  const msg=document.getElementById('om-newmsg');
  const fail=(t)=>{msg.innerHTML='<div class="om-err">\u26a0 '+esc(t)+'</div>';};
  const cat=document.getElementById('om-cat').value;
  const subj=document.getElementById('om-subj').value.trim();
  const jcId=omSelJCId||document.getElementById('om-jcsel').value;
  const cliEl=document.getElementById('om-clisel');
  const cliId=cliEl?cliEl.value:'';
  if(!cat||!subj) return fail('Category and Subject are required');
  // A job card is made when somebody has to go to site, so many tickets start without one.
  // The client is what every ticket must name; a job card names it for them.
  if(!jcId&&!cliId) return fail('Select a client (the job card can be added later)');
  // Mandatory: "how did this reach us" is the question nobody remembers to ask later.
  if(!omChannel) return fail('Choose how this was reported');

  const rep=document.getElementById('om-rep').value.trim();
  const asset=document.getElementById('om-asset').value.trim();
  const err=document.getElementById('om-err').value.trim();
  const desc=document.getElementById('om-desc').value.trim();
  const detail=document.getElementById('om-chandetail').value.trim();
  const atRaw=document.getElementById('om-reportedat').value;

  document.getElementById('om-subtxt').innerHTML='<span class="om-sp"></span> Submitting\u2026';
  msg.innerHTML='';
  try{
    // The job card's client comes across so the ticket stands on its own. A job card whose
    // client the role may not read falls back to the client picked, or to no link at all
    // rather than failing the save. With no job card, the client picked is the client.
    const jc=jcId?omJcData.find(r=>r.id===jcId):null;
    const jcCli=jc?omLinkIds(jc.fields[OM_F.JC_CLI]):[];
    const cli=jcCli.length?jcCli:(cliId?[await omResolveCli(cliId)]:[]);

    const f={
      [TK.channel]:omChannel,
      [TK.category]:cat,
      [TK.subject]:subj,
      [TK.priority]:omPriVal,
      [TK.status]:'New',
      [TK.createdBy]:(TX.me()&&TX.me().user&&TX.me().user.email)||'',
      [TK.reportedAt]:atRaw?sastFieldsToUtcISO(atRaw):new Date().toISOString(),
    };
    if(jcId) f[TK.jc]=[jcId];
    if(cli.length) f[TK.client]=cli;
    if(desc)   f[TK.desc]=desc;
    if(rep)    f[TK.reportedBy]=rep;
    if(asset)  f[TK.asset]=asset;
    if(err)    f[TK.errCode]=err;
    if(detail) f[TK.channelDetail]=detail;
    const con=(document.getElementById('om-consel')||{}).value||'';
    if(con) f[TK.contract]=con;

    const rec=await tktCreate(f);
    // Ticket Ref is a formula, so it exists the moment the record does. No second write, and
    // no window in which a ticket has no reference.
    const ref=(rec&&rec.fields&&rec.fields[TK.ref])||'';

    // Linked to BOTH the job card and the ticket. Filtering the log by job card and a date
    // window would sweep in entries belonging to other tickets on the same installation.
    // A ticket with no job card yet links to the ticket alone.
    try{
      const entry={
        [OM_F.AL_NOTE]:'['+ref+'] ['+omChannel+'] ['+cat+'] ['+omPriVal+'] '+subj
          +(desc?'\n\n'+desc:'')+(rep?'\nReported by: '+rep:'')
          +(detail?'\nSource: '+detail:''),
        [OM_F.AL_TICKET]:[rec.id],
        [OM_F.AL_TYPE]:'Ticket Logged',
      };
      if(jcId) entry[OM_F.AL_JC]=[jcId];
      await omPost(OM_T.ACT,entry);
    }catch(logErr){
      // The ticket is saved and that is the record that matters. Say what did not happen
      // rather than implying the whole thing failed.
      const form=await omAutoForm('tkt',rec.id);
      msg.innerHTML='<div class="om-ok">\u2713 Ticket '+esc(ref)+' logged</div>'+form.html
        +'<div class="om-err">\u26a0 Its activity-log entry could not be written: '+esc(logErr.message)+'</div>';
      document.getElementById('om-subtxt').textContent='\ud83d\udce4 Submit Ticket';
      omTktData=[];
      return;
    }

    // Every ticket raised here gets its form: built, filed against the job card, downloaded.
    // After the log entry, so the entry never waits on a PDF being built.
    msg.innerHTML='<div class="om-ok">\u2713 Ticket '+esc(ref)+' logged</div>'
      +'<div class="om-hint">Building its ticket form\u2026</div>';
    const form=await omAutoForm('tkt',rec.id);
    msg.innerHTML='<div class="om-ok">\u2713 Ticket '+esc(ref)+' logged</div>'+form.html;
    omResetTicketForm();
    omTktData=[];                       // the list re-reads next time it is opened
    // Longer when the form could not be filed, so the warning is read before the screen moves.
    setTimeout(()=>omGoView('jc'),form.problem?6000:2500);
  }catch(e){
    fail(e.message);
  }
  document.getElementById('om-subtxt').textContent='\ud83d\udce4 Submit Ticket';
}

// ── Triage ──
function omTriScore(rec){
  const f=rec.fields,s=omFstr(f,OM_F.JC_STAT),p=omFstr(f,OM_F.JC_PRI);
  if(['Completed','Closed','Cancelled'].includes(s))return -1;
  let sc=0;
  if(p==='Critical')sc+=100;else if(p==='High')sc+=50;else if(p==='Medium')sc+=20;
  if(omOver(rec))sc+=Math.min(Math.abs(f[OM_F.JC_DAYS]||0)*2,60);
  if(s==='In Progress')sc+=10; if(s==='New')sc+=5;
  return sc;
}
function omRenderTriage(){
  // The Triage button was taken off the nav, so nothing routes here any more. The view markup
  // is still in index.html; this guard is what makes removing the rest of it safe.
  const el=document.getElementById('om-triage');
  if(!el) return;
  if(!omJcData.length){el.innerHTML='<div class="om-empty">No data</div>';return;}
  const open=omJcData.filter(r=>omTriScore(r)>=0).sort((a,b)=>omTriScore(b)-omTriScore(a));
  const crit=open.filter(r=>{const p=omFstr(r.fields,OM_F.JC_PRI),d=r.fields[OM_F.JC_DAYS]||0;return p==='Critical'||(omOver(r)&&Math.abs(d)>7);});
  const urg=open.filter(r=>{const p=omFstr(r.fields,OM_F.JC_PRI);return!crit.includes(r)&&(omOver(r)||p==='High');});
  const prog=open.filter(r=>!crit.includes(r)&&!urg.includes(r)&&omFstr(r.fields,OM_F.JC_STAT)==='In Progress');
  const pend=open.filter(r=>!crit.includes(r)&&!urg.includes(r)&&!prog.includes(r));
  el.innerHTML=`
    <div style="font-family:monospace;font-size:9px;color:var(--muted2);padding:7px 10px;background:var(--surface);border:1px solid var(--line);border-radius:8px;margin-bottom:12px;">${open.length} open tickets · sorted by urgency · tap to view</div>
    <div class="om-bucket"><div class="om-bhdr b-crit">🔴 Critical &amp; Long Overdue<span class="om-bcnt">${crit.length}</span></div>${crit.length?crit.map(omJcCard).join(''):'<div class="om-trie">✓ None</div>'}</div>
    <div class="om-bucket"><div class="om-bhdr b-warn">🟡 Overdue &amp; High Priority<span class="om-bcnt">${urg.length}</span></div>${urg.length?urg.map(omJcCard).join(''):'<div class="om-trie">✓ None</div>'}</div>
    <div class="om-bucket"><div class="om-bhdr b-prog">🔵 In Progress<span class="om-bcnt">${prog.length}</span></div>${prog.length?prog.map(omJcCard).join(''):'<div class="om-trie">No active work</div>'}</div>
    <div class="om-bucket"><div class="om-bhdr b-pend">⚪ Pending<span class="om-bcnt">${pend.length}</span></div>${pend.length?pend.map(omJcCard).join(''):'<div class="om-trie">Nothing pending</div>'}</div>`;
}

// ── Clients/People/Log ──
// People / Staff and Activity Log each have a view of their own now (30 Oct 2026); Clients is the report
// (mod-clients.js). The client register list that was the old Clients tab is still drawn by 'clients', unused.
async function omRenderCli(tab,target){
  const el=document.getElementById(target||'om-cli');
  if(!el) return;
  if(tab==='clients'){
    // The register, not this base's copies: every client, with its contracts, and whether this
    // base has a copy yet. Escaped -- client details are typed by people and imported from files.
    const src=omCliData.some(c=>c.fallback)?'This base\u2019s clients (the client register could not be read)'
      :'Client register \u00b7 '+omCliData.length+' clients';
    const m=(s)=>'<div style="font-family:monospace;font-size:9px;color:var(--muted)">'+s+'</div>';
    el.innerHTML='<div class="om-hint" style="margin-bottom:8px">'+esc(src)+'</div>'+(omCliData.length
      ?omCliData.slice().sort((a,b)=>omCliName(a).localeCompare(omCliName(b))).map(r=>{
        const f=r.fields,c=f[OM_F.CL_CONT]||'',em=f[OM_F.CL_EMAIL]||'';
        return '<div class="om-clic"><div style="font-size:13px;font-weight:500;margin-bottom:3px;">'+esc(omCliName(r))+'</div>'
          +(c?m('\ud83d\udc64 '+esc(c)):'')+(em?m('\u2709 '+esc(em)):'')
          +(r.contracts&&r.contracts.length?m('\ud83d\udcc4 '+esc(r.contracts.join(', '))):'')
          +(r.unregistered?m('Not in the register yet'):!r.id&&!r.fallback?m('No copy in '+esc(SCHED_LABEL)+' yet \u2014 made when first used'):'')
          +'</div>';
      }).join('')
      :'<div class="om-empty">No clients</div>');
  }else if(tab==='people'){
    el.innerHTML=omPplData.length?omPplData.map(r=>{
      const f=r.fields,n=f['Name']||'—',role=f['Role']||'',em=f['Email']||'',ph=f['Phone']||'';
      return`<div class="om-clic"><div style="font-size:13px;font-weight:500;">${n}${role?` <span style="font-family:monospace;font-size:9px;color:var(--muted2)">· ${role}</span>`:''}</div>${em?`<div style="font-family:monospace;font-size:9px;color:var(--muted)">✉ ${em}</div>`:''} ${ph?`<div style="font-family:monospace;font-size:9px;color:var(--muted)">📞 ${ph}</div>`:''}</div>`;
    }).join(''):'<div class="om-empty">No people</div>';
  }else{
    el.innerHTML='<div class="om-loading"><span class="om-sp"></span>Loading…</div>';
    try{
      const all=await omFetchFiltered(OM_T.ACT);
      const logs=all.filter(a=>omFstr(a.fields,OM_F.AL_NOTE).trim()!=='');
      el.innerHTML=logs.length?`<div class="om-tl">${logs.slice(0,60).map((a,i)=>{
        const ts=new Date(a.createdTime).toLocaleString('en-ZA',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'});
        const typ=a.fields[OM_F.AL_TYPE]?.name||a.fields[OM_F.AL_TYPE]||'';
        const note=(a.fields[OM_F.AL_NOTE]||'').trim().replace(/</g,'&lt;')||'(empty)';
        const jc=omActJC(a), esc=s=>String(s||'').replace(/</g,'&lt;');
        const meta=[jc.ref?`<span style="color:var(--accent)">${esc(jc.ref)}</span>`:'', jc.client?`🏢 ${esc(jc.client)}`:''].filter(Boolean).join(' · ');
        return`<div class="om-tli"><div class="om-tld ${i===0?'g':''}"></div>`+
          `<div class="om-tlt">${ts}${typ?` · <span style="color:var(--accent)">${typ}</span>`:''}</div>`+
          (meta?`<div style="font-family:monospace;font-size:10px;color:var(--muted);margin:2px 0;">${meta}</div>`:'')+
          `<div class="om-tltx">${note}</div></div>`;
      }).join('')}</div>`:'<div class="om-empty">No activity</div>';
    }catch(e){el.innerHTML=`<div class="om-err">Failed: ${e.message}</div>`;}
  }
}

// ── Navigation ──
function omGoView(name){
  document.querySelectorAll('.om-view').forEach(v=>v.classList.remove('active'));
  document.querySelectorAll('[id^="ombn-"]').forEach(b=>{ b.style.background=''; b.style.color=''; b.classList.remove('active'); b.className=b.className.replace('btn sm','btn ghost sm'); });
  const vEl=document.getElementById('om-view-'+name);
  const bEl=document.getElementById('ombn-'+name);
  if(vEl) vEl.classList.add('active');
  if(bEl){bEl.classList.remove('ghost');bEl.style.background='#f0a500';bEl.style.color='#0a0a0b';}
  omPrevView=omCurrentView; omCurrentView=name;
  if(name==='dash') omRenderDash();
  if(name==='jc')   omApplyJCFilters();
  if(name==='triage') omRenderTriage();
  if(name==='cli')  { if(TX.clientsReport) TX.clientsReport.start(); }
  if(name==='ppl')  omRenderCli('people','om-ppl');
  if(name==='log')  omRenderCli('log','om-log');
  if(name==='newjc'){ omNjcForTkt=''; omRenderNewJC(); }
  if(name==='new')   omSetReportedNow();
  if(name==='tickets') omShowTickets();
  omPaintCat(name);
  omSyncPrintBtn();
}

// ── Two levels on the O&M Tickets bar (Raymond, 24 Nov 2026, as on the delivery app) ──────────────────────────────
// The bar shows Dashboard and the categories; the chosen category's pages are the row beneath (#om-subbar). A ticket
// or job card opened from a list stays under Work. The Dashboard and the "+ New" forms show no row.
const OM_CAT_OF = { tickets:'work', jc:'work', tktdetail:'work', detail:'work', triage:'work',
  cli:'records', ppl:'records', log:'records' };
const OM_CAT_FIRST = { work:'tickets', records:'cli' };
const omLastInCat = {};
function omPaintCat(name){
  const cat = OM_CAT_OF[name] || null;
  if(cat && document.getElementById('ombn-'+name)) omLastInCat[cat]=name;
  document.querySelectorAll('.om-cat').forEach(c=>{
    const on = c.dataset.a1===cat;
    c.classList.toggle('ghost',!on);
    c.style.background = on ? '#f0a500' : '';
    c.style.color = on ? '#0a0a0b' : '';
    c.setAttribute('aria-expanded', String(on));
  });
  const bar=document.getElementById('om-subbar');
  if(!bar) return;
  bar.hidden=!cat;
  bar.querySelectorAll('.om-subgrp').forEach(g=>{ g.hidden = g.dataset.cat!==cat; });
}
function omOpenCat(cat){
  if(!OM_CAT_FIRST[cat]) return;
  omGoView(omLastInCat[cat] || OM_CAT_FIRST[cat]);
}
// The open-ticket count shows on Work too, so it is seen from the Dashboard as it was before the pages moved under it.
(function omMirrorWorkBadge(){
  const src=document.getElementById('om-tktbadge'), dst=document.getElementById('omcat-workbadge');
  if(!src||!dst||typeof MutationObserver!=='function') return;
  const copy=()=>{ const shown=src.style.display!=='none' && src.textContent.trim()!==''; dst.hidden=!shown; dst.textContent=shown?src.textContent:''; };
  new MutationObserver(copy).observe(src,{ attributes:true, childList:true, characterData:true, subtree:true });
  copy();
})();

/**
 * The Print button sits in the top bar, which every tab shares, so it is only offered while the
 * ticket LIST is on screen -- on the calendar it would print something nobody is looking at.
 * Removed outright (data-requires) for a role without tickets:export.
 */
function omSyncPrintBtn(){
  const b=document.getElementById('tktPrintTop'); if(!b)return;
  const tab=document.getElementById('view-omtickets');
  b.hidden=!(tab&&!tab.classList.contains('hidden')&&omCurrentView==='tickets');
  // Excel goes wherever Print goes: the same list, as a spreadsheet.
  const xl=document.getElementById('tktExcelTop'); if(xl) xl.hidden=b.hidden;
  // The sort pickers go wherever the button goes: they mean nothing without it.
  for(const id of ['tktPrintSort','tktPrintDir']){
    const el=document.getElementById(id); if(!el) continue;
    el.hidden=b.hidden;
    if(!el.dataset.init){
      el.dataset.init='1';
      try{ const v=localStorage.getItem('tagex_'+id); if(v&&[...el.options].some(o=>o.value===v)) el.value=v; }catch(e){ /* storage off: defaults */ }
      el.addEventListener('change',()=>{ try{ localStorage.setItem('tagex_'+id,el.value); }catch(e){ /* not remembered */ } });
    }
  }
}

/**
 * How the printed list is ordered: by ticket number, date reported or technician, either way.
 * The server sorts -- it is the one that reads the technicians -- this only names the choice.
 * With the pickers absent (a role without tickets:export) nothing is sent, and the server's
 * default is the order the list always printed in: ticket number, newest first.
 */
function omTktPrintOrder(){
  const s=document.getElementById('tktPrintSort'), d=document.getElementById('tktPrintDir');
  return (s&&d)?{ sort:s.value, dir:d.value }:{};
}

// ── Helpers ──
function omSetDot(state){
  const d=document.getElementById('om-dot');
  if(!d)return;
  d.style.background=state==='live'?'var(--ok)':state==='err'?'var(--bad)':'var(--warn)';
}
function omUpdateBadge(){
  const open=omJcData.filter(omLive).length;
  const b=document.getElementById('om-badge');
  if(!b)return;
  if(open>0){b.style.display='inline';b.textContent=open>99?'99+':open;}else b.style.display='none';
}
// ═══════════════════════════════════════════════════════════
// NEW JOB CARD (create in the scheduler's base, or in C&I)
// ═══════════════════════════════════════════════════════════
// A job card can be raised in C&I from here as well (Raymond, 7 Dec 2026): the person on the O&M
// screen is often the one who learns of a C&I job. Only the form changes base; nothing else on
// this screen does, so the scheduler's cached cards, tickets and clients are never written into C&I.
// C&I's Job Cards share O&M's table and field ids for the core fields (reference, title, client,
// work type, priority, status, progress, dates -- checked live 7 Dec 2026), but not the paper
// form's fields, region, owner category or contract, so those are hidden and not sent for C&I.
// Status and Priority choices differ there, and the app cannot add a choice, so C&I gets its own.
// A C&I card gets its printed form like any other, built and filed in C&I's Documents; the
// paper form's fields C&I has not got print blank. The cover sheet stays O&M / RES.
const NJC_CI='CI';
const NJC_CI_STATS=['Open','In Progress','Awaiting JC Approval','Commercial validation','Technical Authorization',
  'Operational Authorization','Awaitng COC','Awaiting Sign-off','On-Hold','Completed','Cancelled'];
const NJC_CI_PRIS=['Urgent','Critical','High','Medium','Normal','Low'];
let omNjcBase=SCHED_BASE;
// C&I's job card references and clients, read the first time C&I is chosen.
let omNjcCi=null;
const omNjcIsCi=()=>omNjcBase===NJC_CI;
const omNjcClis=()=>omNjcIsCi()?(omNjcCi?omNjcCi.cli:[]):omCliData;
const omNjcCards=()=>omNjcIsCi()?(omNjcCi?omNjcCi.jc:[]):omJcData;
const NJC_TYPES=['Reactive','Preventative','Project','Other','Maintenance','Repair','Inspection','Testing','Replacement','Renovation','Upgrade','Cleaning','Installation ','SSEG','Residential','De-Commissioning'];
const NJC_PRIS=['Critical','High','Medium','Low','Planned Maintenance'];
const NJC_STATS=['New','In Progress','Quotation Pending','COC Pending','Approved','Completed','Monitoring','Closed','Cancelled'];
let omNJCMeta={next:1,width:4,year:String(new Date().getFullYear())};

// Derive next reference + code lists from existing job cards (pattern: OM-YYYY-NNNN/TYPE/ENTITY).
// The prefix is the base's, so RES cards read RES-YYYY-NNNN and are numbered from RES's own cards
// rather than looking like O&M ones.
const NJC_PREFIX=SCHED_BASE==='RES'?'RES':'OM';
// C&I's cards read JC-2026-0142/INS/TE, and its older ones JC2026-0038/...: one sequence, so both match.
const omNjcPrefix=()=>omNjcIsCi()?'JC':NJC_PREFIX;
function omParseRefs(){
  let maxSeq=0,width=4,year=String(new Date().getFullYear());
  const types=new Set(),ents=new Set();
  const re=new RegExp('^'+omNjcPrefix()+(omNjcIsCi()?'-?':'-')+'(\\d{4})-(\\d+)\\/([^/]+)\\/(.+)$','i');
  omNjcCards().forEach(r=>{
    const ref=(r.fields[OM_F.JC_REF]||'').trim(); const m=ref.match(re);
    if(m){ const n=parseInt(m[2],10); if(n>maxSeq)maxSeq=n; width=Math.max(width,m[2].length); types.add(m[3].trim()); ents.add(m[4].trim()); year=m[1]; }
  });
  return {next:maxSeq+1,width,year,types:[...types].sort(),ents:[...ents].sort()};
}
function omRefBuild(){
  const t=(document.getElementById('njc-rtype').value||'').trim();
  const e=(document.getElementById('njc-rent').value||'').trim();
  const seq=String(omNJCMeta.next).padStart(omNJCMeta.width,'0');
  document.getElementById('njc-ref').value=`${omNjcPrefix()}-${omNJCMeta.year}-${seq}/${t}/${e}`;
}
// Every option carries its value explicitly. Without a value attribute a browser sends the option's
// TEXT with surrounding spaces stripped, so a choice Airtable spells with a trailing space --
// Job Type "Installation " -- went out as "Installation", which is not a choice, and the new job
// card was refused (Raymond, 29 Oct 2026). The app cannot create choices, so the exact name matters.
function omFillSelect(id,opts,def){
  const s=document.getElementById(id); if(!s)return;
  s.innerHTML='<option value="">— Select —</option>'+opts.map(o=>`<option value="${esc(o)}"${o===def?' selected':''}>${esc(o.trim()===''?'(blank)':o.trim())}</option>`).join('');
  if(def) s.value=def;
}
function omRenderNewJC(){
  omNjcBase=SCHED_BASE;
  const bs=document.getElementById('njc-base');
  if(bs){
    bs.innerHTML=[SCHED_BASE,NJC_CI].map(b=>'<option value="'+b+'">'+esc(TX.baseLabel(b))+'</option>').join('');
    bs.value=SCHED_BASE; bs.disabled=false;
  }
  omNjcApplyBase();
  // detail selects that do not depend on the base
  omFillSelect('njc-type',NJC_TYPES,'');
  omFillSelect('njc-region',JC_REGIONS,'');
  omFillSelect('njc-entity',JC_ENTITIES,'');
  omFillSelect('njc-opclass',JC_OPCLASSES,'Standard Operational Activity');
  const actBox=document.getElementById('njc-actions');
  if(actBox && !actBox.children.length){
    actBox.innerHTML=JC_ACTIONS_LIST.map(a=>
      `<label><input type="checkbox" value="${esc(a)}"><span>${esc(a)}</span></label>`).join('');
  }
  omFillSelect('njc-owner',OWNER_CATS,'');
  // dates
  document.getElementById('njc-iss').value=new Date().toISOString().slice(0,10);
  document.getElementById('njc-due').value='';
  document.getElementById('njc-prog').value='0';
  document.getElementById('njc-title').value='';
  document.getElementById('njc-msg').innerHTML='';
}
/** Everything on the form that follows the base it creates in: numbering, choices, clients, fields shown. */
function omNjcApplyBase(){
  const ci=omNjcIsCi();
  document.querySelectorAll('#om-view-newjc .njc-omonly').forEach(el=>{ el.style.display=ci?'none':''; });
  const note=document.getElementById('njcBaseNote'); if(note) note.textContent=TX.baseLabel(omNjcBase);
  const hint=document.getElementById('njc-basehint');
  if(hint) hint.textContent=ci
    ?'C\u0026I keeps fewer job card fields: region, owner, the paper form\u2019s fields and the contract are not kept there, so they print blank on its form.'
    :'';
  omNJCMeta=omParseRefs();
  // reference code datalists + sensible defaults
  document.getElementById('njc-typelist').innerHTML=omNJCMeta.types.map(t=>`<option value="${esc(t)}">`).join('');
  document.getElementById('njc-entlist').innerHTML=omNJCMeta.ents.map(t=>`<option value="${esc(t)}">`).join('');
  document.getElementById('njc-rtype').value=omNJCMeta.types.includes('MAINT')?'MAINT':(omNJCMeta.types[0]||'MAINT');
  document.getElementById('njc-rent').value=omNJCMeta.ents.includes('TE')?'TE':(omNJCMeta.ents[0]||'TE');
  document.getElementById('njc-seqnote').textContent=`· next #${String(omNJCMeta.next).padStart(omNJCMeta.width,'0')} (editable)`;
  omRefBuild();
  omFillSelect('njc-pri',ci?NJC_CI_PRIS:NJC_PRIS,ci?'Normal':'Medium');
  omFillSelect('njc-stat',ci?NJC_CI_STATS:NJC_STATS,ci?'Open':'New');
  // client list (existing + new): the chosen base's own copies
  omPopNjcClients('');
  omFillContractSel('njc-contract',null,'');
  omCancelNewCli('njc');
}
/**
 * Empty the form once a job card is saved (Raymond, 7 Dec 2026), ready for the next one. The base
 * chosen and the message saying what was made stay; the number moves on to the next free one,
 * since the card just made is now among the cards it counts.
 */
function omNjcClear(){
  omNjcApplyBase(); // numbering, Status / Priority defaults, client list, contract, new-client box
  ['njc-title','njc-raisedby','njc-actother','njc-prevnotes','njc-gennotes','njc-prescope','njc-due',
   'njc-type','njc-region','njc-entity','njc-owner'].forEach(id=>{ const e=document.getElementById(id); if(e) e.value=''; });
  document.getElementById('njc-opclass').value='Standard Operational Activity';
  document.querySelectorAll('#njc-actions input[type=checkbox]').forEach(x=>{ x.checked=false; });
  document.getElementById('njc-iss').value=new Date().toISOString().slice(0,10);
  document.getElementById('njc-prog').value='0';
}
/** The "Create in" picker. C&I's cards and clients are read the first time it is chosen. */
async function omNjcSetBase(b){
  const bs=document.getElementById('njc-base'), msg=document.getElementById('njc-msg');
  if(b!==SCHED_BASE&&b!==NJC_CI){ if(bs) bs.value=omNjcBase; return; }
  if(b===NJC_CI&&!omNjcCi){
    if(bs) bs.disabled=true;
    msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Reading C\u0026I job cards and clients\u2026</div>';
    try{
      const [jc,cli]=await Promise.all([
        TX.list(NJC_CI,'job_cards',{fields:[OM_F.JC_REF],pageSize:100,returnFieldsByFieldId:true}).then(r=>r.records||[]),
        omLoadClients(NJC_CI),
      ]);
      omNjcCi={jc,cli};
      msg.innerHTML='';
    }catch(e){
      msg.innerHTML='<div class="om-err">\u2715 Could not read C\u0026I: '+esc(TX.errorText?TX.errorText(e):e.message)+'</div>';
      if(bs){ bs.disabled=false; bs.value=omNjcBase; }
      return;
    }
    if(bs) bs.disabled=false;
  }
  omNjcBase=b;
  omNjcApplyBase();
}
/** The New Job Card client list, keeping `keep` chosen if it is still offered. */
function omPopNjcClients(keep){
  const sel=document.getElementById('njc-cli'); if(!sel) return;
  const clients=omPickableClis(omNjcClis());
  sel.innerHTML='<option value="">— Select client —</option>'+clients.map(omCliOption).join('');
  omOfferNewCli(sel);
  if(keep&&clients.some(c=>omCliVal(c)===keep)) sel.value=keep;
  if(TX.pick) TX.pick.refresh(sel);
}
function omCliPick(){
  if(omNjcIsCi()) return; // C&I job cards carry no contract field
  const v=document.getElementById('njc-cli').value;
  omFillContractSel('njc-contract',v?omCliByVal(v):null,'');
}

// ── A new client, from the "+ New client" row under a client picker ──
//
// It goes into the register at once (/api/client-register create), not when the ticket or job card
// is saved: the client exists whatever happens to the form, and is chosen in the picker like any
// other. A name already in the register is not made twice -- that client is chosen instead.
const OM_NC_SEL={om:'om-clisel',njc:'njc-cli'};
function omPickCreate(e){
  const p=Object.keys(OM_NC_SEL).find(k=>OM_NC_SEL[k]===(e.target&&e.target.id)); if(!p) return;
  const box=document.getElementById(p+'-nc'); if(!box) return;
  ['name','cont','mob','email','site'].forEach(k=>{const el=document.getElementById(p+'-nc-'+k); if(el) el.value='';});
  // What was typed becomes the name -- unless it was a number, which was a search, not a name.
  const t=String((e.detail&&e.detail.text)||'').trim();
  if(t&&!/^(?:te)?(?:sub|sol)?[\s\-_]*\d/i.test(t)) document.getElementById(p+'-nc-name').value=t;
  document.getElementById(p+'-nc-msg').innerHTML='';
  box.hidden=false;
  document.getElementById(p+'-nc-name').focus();
}
function omCancelNewCli(p){ const b=document.getElementById(p+'-nc'); if(b) b.hidden=true; }
async function omSaveNewCli(p){
  const v=(k)=>{const el=document.getElementById(p+'-nc-'+k); return el?el.value.trim():'';};
  const msg=document.getElementById(p+'-nc-msg'), name=v('name');
  if(!name){ msg.innerHTML='<div class="om-err">\u26a0 The client needs a name</div>'; return; }
  msg.innerHTML='<div class="om-loading"><span class="om-sp"></span>Saving to the client register\u2026</div>';
  let pick='';
  const base=p==='njc'?omNjcBase:SCHED_BASE, list=p==='njc'?omNjcClis():omCliData;
  try{
    const r=await TX.request('/api/client-register',{op:'create',base,name,
      contact:v('cont'),mobile:v('mob'),email:v('email'),sites:v('site')});
    const c={id:r.mirrorId,regId:r.clientId,mirrors:[r.mirrorId],status:'Active',contracts:[],contractDetails:[],
      palladium:'',address:'',phone:'',mobile:v('mob'),siteInfo:[],
      fields:{[OM_F.CL_NAME]:name,[OM_F.CL_CONT]:v('cont'),[OM_F.CL_EMAIL]:v('email'),[OM_F.CL_SITE]:v('site')}};
    list.push(c); pick=omCliVal(c);
  }catch(e){
    const twin=e&&e.reason==='client_exists'?list.find(x=>x.regId===(e.payload&&e.payload.clientId)):null;
    if(!twin){
      msg.innerHTML='<div class="om-err">\u2715 '+esc(e&&e.reason==='client_exists'
        ?((e.payload&&e.payload.name)||name)+' is already in the client register. Reload to see them.'
        :(TX.errorText?TX.errorText(e):e.message))+'</div>';
      return;
    }
    pick=omCliVal(twin);
    toast(omCliName(twin)+' is already in the client register, so they were chosen','ok');
  }
  msg.innerHTML='';
  omCancelNewCli(p);
  omPopTktCliDropdown(); omPopNjcClients(document.getElementById('njc-cli')?document.getElementById('njc-cli').value:'');
  const sel=document.getElementById(OM_NC_SEL[p]);
  if(sel&&[...sel.options].some(o=>o.value===pick)){ sel.value=pick; sel.dispatchEvent(new Event('change',{bubbles:true})); }
}
async function omSubmitNewJC(){
  const msg=document.getElementById('njc-msg'), btn=document.getElementById('njc-subtxt');
  const ref=document.getElementById('njc-ref').value.trim();
  const title=document.getElementById('njc-title').value.trim();
  if(!ref){ msg.innerHTML='<div class="om-err">⚠ Reference is required</div>'; return; }
  if(!title){ msg.innerHTML='<div class="om-err">⚠ Title is required</div>'; return; }
  const cliVal=document.getElementById('njc-cli').value;
  if(!cliVal){ msg.innerHTML='<div class="om-err">⚠ Select a client or add a new one</div>'; return; }
  // duplicate-reference guard
  if(omNjcCards().some(r=>(r.fields[OM_F.JC_REF]||'').trim().toLowerCase()===ref.toLowerCase())){
    msg.innerHTML=`<div class="om-err">⚠ Reference ${ref} already exists</div>`; return;
  }
  btn.innerHTML='<span class="om-sp"></span> Creating…';
  try{
    // 1. create client on the fly if needed
    // A new client is saved from the picker's "+ New client" row before this point, so the
    // client is always one already in the list.
    const ci=omNjcIsCi();
    const clientId=await omResolveCli(cliVal,omNjcBase,omNjcClis());
    // 2. assemble job card fields (write by field ID; selects as option-name strings)
    const f={[OM_F.JC_REF]:ref,[OM_F.JC_TITLE]:title,[OM_F.JC_CLI]:[clientId]};
    const ty=document.getElementById('njc-type').value; if(ty)f[OM_F.JC_TYPE]=ty;
    const pr=document.getElementById('njc-pri').value;  if(pr)f[OM_F.JC_PRI]=pr;
    const stt=document.getElementById('njc-stat').value;if(stt)f[OM_F.JC_STAT]=stt;
    const own=document.getElementById('njc-owner').value;if(own&&!ci)f[OM_F.JC_OWNER]=own;
    const pg=document.getElementById('njc-prog').value; if(pg!=='')f[OM_F.JC_PROG]=Number(pg)||0;
    const iss=document.getElementById('njc-iss').value; if(iss)f[OM_F.JC_ISS]=iss;
    const due=document.getElementById('njc-due').value; if(due)f[OM_F.JC_DUE]=due;

    // The paper form's own fields, for the ones that are known when a job card is raised.
    // The rest -- the inspection, the signatures, the client's acceptance -- are filled in as
    // the job runs, on the detail screen.
    const put=(elId,fid)=>{ const e=document.getElementById(elId);
      const v=e?String(e.value||'').trim():''; if(v) f[fid]=v; };
    if(ci) return omSubmitNewCiJC(f,ref,msg,btn);
    put('njc-region',   OM_F.JC_REGION);
    put('njc-contract', OM_F.JC_CONTRACT);
    put('njc-entity',   JCF.JC_ENTITY);
    put('njc-raisedby', JCF.JC_RAISEDBY);
    put('njc-opclass',  JCF.JC_OPCLASS);
    put('njc-actother', JCF.JC_ACTOTHER);
    put('njc-prevnotes',JCF.JC_PREVNOTES);
    put('njc-gennotes', JCF.JC_GENNOTES);
    put('njc-prescope', JCF.JC_PRESCOPE);
    const acts=[...document.querySelectorAll('#njc-actions input:checked')].map(x=>x.value);
    if(acts.length) f[JCF.JC_ACTIONS]=acts;
    const rec=await omPost(OM_T.JC,f);
    let tktNote='';
    if(omNjcForTkt&&rec&&rec.id){
      const tid=omNjcForTkt; omNjcForTkt='';
      const tref=omFstr((omTktData.find(r=>r.id===tid)||{fields:{}}).fields,TK.ref)||'the ticket';
      try{ await omTktLinkJc(tid,rec.id,ref); tktNote='<div class="om-ok">\u2713 Attached to '+esc(tref)+'</div>'; }
      catch(e){ tktNote='<div class="om-err">\u26a0 Not attached to '+esc(tref)+': '+esc(e.message)+'. Attach it from the ticket.</div>'; }
    }
    // Every job card raised here gets its printed form straight away: built, filed in the job
    // card's documents and downloaded. The button stays for a second copy. The job card is
    // said to exist before the form is built: it does, and building takes a few seconds.
    msg.innerHTML=`<div class="om-ok">✓ Job Card created: <strong>${esc(ref)}</strong></div>`+tktNote
      +'<div class="om-hint">Building its job card form\u2026</div>';
    const form=rec&&rec.id ? await omAutoForm('jc',rec.id) : { html:'', problem:'' };
    const canPrint = rec && rec.id && TX.can('job_cards','export');
    msg.innerHTML=`<div class="om-ok">✓ Job Card created: <strong>${esc(ref)}</strong></div>`+tktNote+form.html
      +(canPrint
        ? `<div style="margin-top:8px"><button class="btn sm" data-act="omJcForm" data-a1="${esc(rec.id)}">\ud83d\udcc4 Download the job card again</button></div>`
        : '');
    await omLoadAll(true);
    omNjcClear(); // emptied for the next job card
    // The list is one tap away; leaving on a timer would take the button with it.
    if(!canPrint) setTimeout(()=>omGoView('jc'),1300);
  }catch(e){ msg.innerHTML=`<div class="om-err">✕ ${e.message}</div>`; }
  btn.textContent='➕ Create Job Card in Airtable';
}
/** A job card in C&I: created there and nowhere else. No form, no ticket, no reload of this base. */
async function omSubmitNewCiJC(f,ref,msg,btn){
  try{
    const r=await TX.api({ op:'create', base:NJC_CI, table:'job_cards', fields:f, params:{ returnFieldsByFieldId:true } });
    const rec=(r.records||[])[0];
    if(rec&&omNjcCi) omNjcCi.jc.push({ id:rec.id, fields:{ [OM_F.JC_REF]:ref } });
    const made='<div class="om-ok">\u2713 Job Card created in C\u0026I: <strong>'+esc(ref)+'</strong></div>'
      +'<div class="om-hint">It is in the C\u0026I base, so it is not in this list.</div>';
    // Its form, as an O&M card gets: built, filed in C&I's Documents against it, and downloaded.
    msg.innerHTML=made+'<div class="om-hint">Building its job card form\u2026</div>';
    const form=rec&&rec.id ? await omAutoForm('jc',rec.id,{ base:NJC_CI }) : { html:'' };
    msg.innerHTML=made+form.html
      +(rec&&rec.id&&TX.can('job_cards','export')
        ? '<div style="margin-top:8px"><button class="btn sm" data-act="omJcForm" data-a1="'+esc(rec.id)+'" data-a2="'+NJC_CI+'">\ud83d\udcc4 Download the job card again</button></div>'
        : '');
    omNjcClear();
  }catch(e){ msg.innerHTML=`<div class="om-err">✕ ${esc(TX.errorText?TX.errorText(e):e.message)}</div>`; }
  btn.textContent='➕ Create Job Card in Airtable';
}

  // ══════════════════════════════════════════════════════════════════════════
  // DECLARATIVE EVENT DISPATCH
  //
  // Replaces the 44 inline on*= handlers this module used to carry. Those are blocked by the
  // Content-Security-Policy, and relaxing the policy for one module would weaken it for the
  // whole application — the delivery note app included.
  //
  // Markup now says what it wants:
  //     <button data-act="omGoView" data-a1="jc">
  //     <input data-on="input" data-act="omFilterJCs" data-a1="@val">
  //
  // One listener per event type on the module root handles all of it, including markup this
  // module generates at runtime — no rebinding after a re-render.
  // ══════════════════════════════════════════════════════════════════════════

  // Only these can be triggered from markup. A name not on the list does nothing, so a
  // stray or injected data-act cannot reach anything it was not meant to.
  function actionRegistry() {
    const reg = {};
    const add = (name, fn) => { if (typeof fn === 'function') reg[name] = fn; };
    add('omGoView', typeof omGoView === 'function' ? omGoView : null);
    add('omOpenCat', typeof omOpenCat === 'function' ? omOpenCat : null);
    add('omSetFilter', typeof omSetFilter === 'function' ? omSetFilter : null);
    add('omStatDrill', typeof omStatDrill === 'function' ? omStatDrill : null);
    add('omTktSetContract', omTktSetContract);
    add('omJcSetContract', omJcSetContract);
    add('omEqAdd', omEqAdd);
    add('omSelPri', typeof omSelPri === 'function' ? omSelPri : null);
    add('omSelChan', typeof omSelChan === 'function' ? omSelChan : null);
    add('omSetTktFilter', typeof omSetTktFilter === 'function' ? omSetTktFilter : null);
    add('omFilterTkts', typeof omFilterTkts === 'function' ? omFilterTkts : null);
    add('omOpenTicket', typeof omOpenTicket === 'function' ? omOpenTicket : null);
    add('omTktCliPick', typeof omTktCliPick === 'function' ? omTktCliPick : null);
    add('omTktNewJc', typeof omTktNewJc === 'function' ? omTktNewJc : null);
    add('omCloseTicket', typeof omCloseTicket === 'function' ? omCloseTicket : null);
    add('omTktStatus', typeof omTktStatus === 'function' ? omTktStatus : null);
    add('omTktSaveMonitoring', typeof omTktSaveMonitoring === 'function' ? omTktSaveMonitoring : null);
    add('omBookVisit', typeof omBookVisit === 'function' ? omBookVisit : null);
    add('omTktReport', typeof omTktReport === 'function' ? omTktReport : null);
    add('omTktAddFiles', omTktAddFiles);
    add('omTktFilesPicked', omTktFilesPicked);
    add('omTktOpenFile', omTktOpenFile);
    add('omTktForm', typeof omTktForm === 'function' ? omTktForm : null);
    add('omCoverSheet', typeof omCoverSheet === 'function' ? omCoverSheet : null);
    add('omTktPrintList', typeof omTktPrintList === 'function' ? ()=>omTktPrintList('pdf') : null);
    add('omTktExcelList', omTktExcelList);
    add('omJcForm', typeof omJcForm === 'function' ? omJcForm : null);
    add('omTktPullHistory', typeof omTktPullHistory === 'function' ? omTktPullHistory : null);
    add('omPullAll', typeof omPullAll === 'function' ? omPullAll : null);
    add('omPullNone', typeof omPullNone === 'function' ? omPullNone : null);
    add('omPullCount', typeof omPullCount === 'function' ? omPullCount : null);
    add('omPullCancel', typeof omPullCancel === 'function' ? omPullCancel : null);
    add('omPullApply', typeof omPullApply === 'function' ? omPullApply : null);
    add('omTktPickSpare', typeof omTktPickSpare === 'function' ? omTktPickSpare : null);
    add('omTktSpareStep', typeof omTktSpareStep === 'function' ? omTktSpareStep : null);
    add('omTktRequestSpares', typeof omTktRequestSpares === 'function' ? omTktRequestSpares : null);
    add('omTktAttachJc', typeof omTktAttachJc === 'function' ? omTktAttachJc : null);
    add('omTktAddNote', typeof omTktAddNote === 'function' ? omTktAddNote : null);
    add('omTktSaveResolution', typeof omTktSaveResolution === 'function' ? omTktSaveResolution : null);
    add('omTktSaveCost', typeof omTktSaveCost === 'function' ? omTktSaveCost : null);
    add('omFilterJCs', typeof omFilterJCs === 'function' ? omFilterJCs : null);
    add('omCliPick', typeof omCliPick === 'function' ? omCliPick : null);
    add('omCliEditOpen', typeof omCliEditOpen === 'function' ? omCliEditOpen : null);
    add('omCliEditSave', typeof omCliEditSave === 'function' ? omCliEditSave : null);
    add('omSaveNewCli', typeof omSaveNewCli === 'function' ? omSaveNewCli : null);
    add('omCancelNewCli', typeof omCancelNewCli === 'function' ? omCancelNewCli : null);
    add('omJCPick', typeof omJCPick === 'function' ? omJCPick : null);
    add('omRefBuild', typeof omRefBuild === 'function' ? omRefBuild : null);
    add('omSetOwner', typeof omSetOwner === 'function' ? omSetOwner : null);
    add('omSetSort', typeof omSetSort === 'function' ? omSetSort : null);
    add('omSubmit', typeof omSubmit === 'function' ? omSubmit : null);
    add('omSubmitNewJC', typeof omSubmitNewJC === 'function' ? omSubmitNewJC : null);
    add('omNjcSetBase', omNjcSetBase);
    add('omJcSet', typeof omJcSet === 'function' ? omJcSet : null);
    add('omJcMulti', typeof omJcMulti === 'function' ? omJcMulti : null);
    add('omCloseDetail', typeof omCloseDetail === 'function' ? omCloseDetail : null);
    add('omOpenDetail', typeof omOpenDetail === 'function' ? omOpenDetail : null);
    add('omUpdStat', typeof omUpdStat === 'function' ? omUpdStat : null);
    add('omUpdProg', typeof omUpdProg === 'function' ? omUpdProg : null);
    add('omUpdDue', typeof omUpdDue === 'function' ? omUpdDue : null);
    add('omLogNote', typeof omLogNote === 'function' ? omLogNote : null);
    add('omAddNote', typeof omAddNote === 'function' ? omAddNote : null);
    add('dashApply', typeof dashApply === 'function' ? dashApply : null);
    add('dashClear', typeof dashClear === 'function' ? dashClear : null);
    add('openDetail', typeof openDetail === 'function' ? openDetail : null);
    add('omProgPreview', omProgPreview);
    add('omCostSet', typeof omCostSet === 'function' ? omCostSet : null);
    add('omCostTrips', typeof omCostTrips === 'function' ? omCostTrips : null);
    add('omCostStart', typeof omCostStart === 'function' ? omCostStart : null);
    return reg;
  }

  /** Live preview while dragging the progress slider; the commit happens on change. */
  function omProgPreview(id, value) {
    const bar = document.getElementById('om-pb-' + id);
    const label = document.getElementById('om-pv-' + id);
    if (bar) bar.style.width = value + '%';
    if (label) label.textContent = value + '%';
  }

  function resolveArg(raw, el) {
    if (raw === '@el') return el;
    if (raw === '@val') return el.value;
    if (raw === '@checked') return el.checked;
    return raw;
  }

  function dispatch(evtName, e, reg) {
    // `data-on` names the event; its absence means click.
    const sel = evtName === 'click'
      ? '[data-act]:not([data-on]), [data-on="click"]'
      : `[data-on="${evtName}"], [data-on2="${evtName}"]`;
    const el = e.target.closest(sel);
    if (!el || !el.closest('#schedApp')) return;

    const secondary = el.getAttribute('data-on2') === evtName;
    const name = secondary ? el.getAttribute('data-act2') : el.getAttribute('data-act');
    const fn = reg[name];
    if (!fn) return;

    const prefix = secondary ? 'b' : 'a';
    const args = [];
    for (let i = 1; i <= 6; i++) {
      const v = el.getAttribute(`data-${prefix}${i}`);
      if (v === null) break;
      args.push(resolveArg(v, el));
    }
    try { fn.apply(null, args); }
    catch (err) { console.error(`[scheduler] ${name} failed:`, err); }
  }

  function bindDispatch(root) {
    const reg = actionRegistry();
    ['click', 'change', 'input'].forEach((evtName) => {
      root.addEventListener(evtName, (e) => dispatch(evtName, e, reg));
    });
    // A client picker's "+ New client" row (pick.js). Not a data-act: the picker raises it.
    root.addEventListener('tx-pick-create', (e) => omPickCreate(e));
  }

  // ══════════════════════════════════════════════════════════════════════════
  // BOOT — runs when the platform reports a signed-in session
  // ══════════════════════════════════════════════════════════════════════════

  async function start() {
    if (booted) return;

    // Not rendered at all for a role without site visits. The tab is removed too, so this
    // is a backstop rather than the primary control.
    if (!TX.can('site_visits', 'view')) return;

    booted = true;
    try {
      wireBasePicker();
      wireScheduler();
      bindDispatch(document.getElementById('schedApp'));
      await loadAll();
      refreshFilters();
      render();
      startAutoRefresh();
    } catch (e) {
      booted = false;
      const host = document.getElementById('calHost');
      if (host) {
        host.innerHTML = '<div class="om-err" style="margin:20px">Could not load the schedule: '
          + TX.esc(TX.errorText(e)) + '</div>';
      }
    }
  }

  function stop() {
    booted = false;
    try { clearInterval(_autoRefreshTimer); } catch (e) { /* never started */ }
  }

  // Exposed so the page can start this module once a session exists, rather than loading
  // four Airtable tables before anyone has signed in. In the combined operations platform
  // the module shell calls this the first time the Scheduler tab is opened; here boot.js
  // calls it on auth:ready.
  TX.scheduler = { start, stop, isBooted: () => booted };
  TX.on('auth:signedout', stop);
})();
