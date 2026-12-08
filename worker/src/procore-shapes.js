// ===========================================================================
// procore-shapes.js — every Procore fact HANDOFF depends on lives here, so
// confirming or correcting one is a single-file change. Nothing else in the
// worker should hardcode a Procore path, payload wrapper, or field name.
//
// Two tiers of confidence, marked inline:
//   - CONFIRMED: proven live elsewhere in the suite (punch-worker's
//     buildProcoreWriteback / buildProcoreChecklist are the primary source —
//     that code was verified against real writes on this exact Procore
//     account) or confirmed directly by Ben.
//   - TODO(sandbox) / TODO(ben): still a guess; needs one real check before
//     the dependent feature is trusted.
// ===========================================================================

// Procore's Create/Patch Project rejects anything but a real ISO-3166 alpha-2
// country code, and additionally rejects state_code whenever country_code is
// missing/invalid ("cannot be set without a country") -- so a bid's raw
// Procore address.country holding free text like "Canada" instead of "CA"
// 422s the whole create, cascading to reject state_code too even though state
// was fine. CONFIRMED live 2026-11-04 (Ben: "ON - Pharmed Construction Ltd.
// - Aevum PETG Pod & Door Install" failed create on exactly this). Einbau
// only operates in Canada and the US -- clamp to one of those two rather than
// passing an unvalidated value through.
function normalizeCountryCode(raw) {
  return String(raw || "").trim().toUpperCase() === "US" ? "US" : "CA";
}

// ---------------------------------------------------------------------------
// Bid Board
// ---------------------------------------------------------------------------
export const BID_BOARD = {
  // CONFIRMED by full probe sweep 2026-09-05 (4,255 bid records).
  //
  // The endpoint supports ONLY page + per_page — no server-side status /
  // archived / sort filter (all silently ignored). So the "Awarded, not yet
  // handed off" set is found by paging the whole board and filtering here.
  // That's too slow for an interactive request, so bids.js caches the result
  // in `bid_cache` (refreshed by the 6h cron + on demand) and GET /bids reads
  // the cache. See scanAwardedBids() in bids.js.
  //
  // Response envelope: { "data": [ ...records... ] } — NOT a bare array.
  // Records carry: id (string), name, description, status, archived,
  // project_id (null until converted to a Portfolio project), project_number,
  // customer_company {id, name}, address {street, city, state, zip, country}
  // (frequently all null), stats.total, due_date (the BID due date — NOT a
  // project timeline), estimator_user_id. No project_type, no start/end dates,
  // no board-column field.
  listPath: (companyId) => `/companies/${companyId}/estimating/bid_board_projects`,
  version: "v2.0",

  // The board's "Awarded" column = status COMPLETE and not archived (matches
  // the column's count of 230 exactly). The board's other columns map to
  // status too (relabeled by Estimating 2026-11-18 — added "On Hold (120
  // days+)" and shifted every other column down one; "S/I Queue" is gone —
  // confirmed via CRM/SCOUT against live per-status counts, not an API):
  // Estimating Queue->TO_DO, Submitted (30 days)->ESTIMATING, Active (30-60
  // days)->BID_SUBMITTED, Active (60-90 days)->ACCEPTED, On Hold (120
  // days+)->IN_PROGRESS, Watch List->DELAYED, Awarded->COMPLETE, Lost ENA/
  // CNA->LOST, Invitation (shows only when it has bids)->INVITATION,
  // Archived->archived:true.
  isAwarded(bid) {
    return bid.status === "COMPLETE" && bid.archived === false;
  },

  // What GET /bids actually offers: Awarded AND not already turned into a
  // Portfolio project (project_id null). ~20 of the 230 Awarded bids.
  isReadyToHandOff(bid) {
    return BID_BOARD.isAwarded(bid) && !bid.project_id;
  },

  // CONFIRMED live 2026-09-29 (probed against a real bid via /admin/procore-probe).
  // A real sub-resource, unlike most guesses on this record — Response envelope
  // { "data": [ {id, updated_at, value} ] }, `value` being the free-text note body
  // (in practice, whatever gets pasted in — CRM follow-ups, estimator remarks, no
  // fixed shape). This is the closest thing to durable SCOUT/estimator context
  // HANDOFF can reach without the parked SCOUT->HANDOFF push (see root README) —
  // richer than `bid.description`, which is the only other free-text field on the
  // bid record itself.
  notesPath: (companyId, bidId) => `/companies/${companyId}/estimating/bid_board_projects/${bidId}/notes`,
  notesVersion: "v2.0",

  // NO per-bid drawings/documents path exists — probed 2026-09-29. Every
  // bid_board_projects/{id} sub-resource guess 404'd (/documents, /attachments,
  // /files, /media, /estimate_documents, /tender_documents). The company-wide
  // generic Documents tool (`GET /rest/v1.0/companies/{co}/documents`) DOES
  // respond, but its `filterable_id`/`filterable_type=bid_board_project` query
  // params are silently ignored (same footgun as the Bid Board's own ignored
  // filters) — it just returns the whole unscoped company document library
  // (safety talks, HMMS, warranty templates, ...), not this bid's files. So
  // there is no confirmed way to programmatically fetch "this bid's drawings".
  // Per Ben (2026-09-29): drawings at this stage live in Procore's estimate
  // documents folder OR locally on an estimator's own machine — i.e. even if
  // the API gap were solved, the local-file case still needs a manual upload
  // path. Gate-side manual upload (same R2 pattern as po_document) covers both
  // cases uniformly; don't spend more time guessing at an auto-pull path here.
  //
  // UPDATE 2026-10-01: this dead end is PRE-creation only (bid stage). POST-
  // creation, once a real Portfolio project exists, punch-worker proves a real
  // read path live: `GET /rest/v1.0/projects/{project_id}/documents` returns
  // the top-level folder list, then `GET /rest/v1.0/folders/{folder.id}
  // ?project_id={projectId}` returns that folder's files. Einbau's own standard
  // project folder names (confirmed live): "02b IFC Drawings-Shop Drawings" and
  // "03 Quotes-P.O". So HANDOFF could auto-pull whatever's already in those
  // folders for context once the project is created — matches the timing
  // scope_summary already runs at (post_creation). Not wired in yet. Write-side
  // (uploading a document) is still unconfirmed anywhere in the suite —
  // punch-worker only ever reads documents, never uploads one.

  // Structured field copy — NO document parsing (Ben). `project_type` and a
  // real start/end timeline are NOT on the bid record, so they're left null
  // for the estimator to set in the gate (checklist.js defaults type to
  // Contract; `due_date` is deliberately not mapped — it's the bid deadline,
  // not the project schedule).
  toDraft(bid) {
    return {
      name: bid.name || null,
      project_number: bid.project_number || null,
      project_type: null,
      customer_name: bid.customer_company?.name || null,
      customer_company_id: bid.customer_company?.id ? String(bid.customer_company.id) : null,
      address: {
        street: bid.address?.street || null,
        city: bid.address?.city || null,
        state_code: bid.address?.state || null, // bid uses `state`, project uses `state_code`
        postal_code: bid.address?.zip || null,
        country_code: normalizeCountryCode(bid.address?.country),
      },
      estimate_total: bid.stats?.total ?? null,
      estimator_user_id: bid.estimator_user_id ? String(bid.estimator_user_id) : null,
      timeline: { start_date: null, end_date: null },
    };
  },
};

// ---------------------------------------------------------------------------
// Project stages
//
// CONFIRMED (Ben, 2026-09-04): the delineation between Active and Inactive
// stages lives in the same place punch-worker's Budget Importer / Stage
// Enforcer already use it — an INACTIVE deny-list, not an allow-list, checked
// alongside Procore's own native `project.active` boolean. Three independent
// call sites across PUNCH and TALLY agree on this set:
//   - punch-worker's Portfolio sync excludes "Cancelled" outright
//   - punch-worker's Budget Importer excludes "Cancelled", "Completed and
//     Invoiced", "Overhead"
//   - punch-worker's Stage Enforcer / TALLY's INACTIVE_STAGES both treat
//     "On Hold" and "Completed and Invoiced" as needing a nudge back to
//     attention
// Unioned, that's the INACTIVE_STAGES set below. Follow the same deny-list
// pattern here rather than trying to guess a positive "active stages" list.
// ---------------------------------------------------------------------------
export const STAGES = {
  // GET companies/{co}/project_stages — CONFIRMED by probe 2026-09-05. The
  // account's full stage list (id / name):
  //   3                "Course of Construction"   (default_stage)
  //   562949953421313  "Bidding"                  (is_bidding_stage)
  //   562949953421314  "Pre-Construction"
  //   562949953421315  "Warranty"
  //   562949953421316  "Post-Construction"
  //   562949953443621  "Construction - T&M"
  //   562949953443622  "Overhead"
  //   562949953483254  "Service Call"
  //   5629499535107xx  "Course of Construction >25% / <25% / 50% / 75%"
  //   562949953510803  "Significant Completion"
  //   562949953510804  "Completed"
  //   562949953510805  "Completed and Invoiced"
  //   562949953510806  "Cancelled"
  //   562949953514618  "Back Log"
  //   562949953524467  "On Hold"
  //   562949953524533  "Billing Review Required"
  listPath: (companyId) => `/companies/${companyId}/project_stages`,
  version: "v1.0",

  INACTIVE_STAGES: new Set(["Cancelled", "Completed and Invoiced", "On Hold", "Overhead"]),

  // CONFIRMED: "Course of Construction" (id 3, default_stage) is the account's
  // main active construction stage — a new handed-off project lands here.
  // There is NO holding/"Pending Setup" stage in this model.
  TARGET_CREATE_STAGE: "Course of Construction",

  idByName(stages, name) {
    const hit = (stages || []).find((s) => (s.name || "").toLowerCase() === (name || "").toLowerCase());
    return hit ? hit.id : null;
  },

  // A project counts toward PM workload / is eligible to be handed off into
  // only if Procore's own `active` flag is true AND its stage isn't one of the
  // terminal/paused ones above.
  isActiveStage(project) {
    return project.active === true && !STAGES.INACTIVE_STAGES.has(PROJECT.extractStage(project));
  },
};

// ---------------------------------------------------------------------------
// Custom field IDs — CONFIRMED twice over: punch-worker's PROCORE_CUSTOM_FIELDS
// (verified against real writes) AND a HANDOFF probe 2026-09-05 that read them
// straight off a live project:
//   custom_field_73165           -> {data_type:"vendor", value:{id, label}}   (Customer)
//   custom_field_562949953929326 -> {data_type:"string", value:"tbd"}         (PO Number)
//   custom_field_562949953942386 -> {data_type:"lov_entry", value:{id,label}} (Currency; CURRENCY_OPTIONS below)
//   custom_field_562949953962855 -> {data_type:"people", value:{id,user_ids}} (PM, front-page field)
// Reads come back nested under `project.custom_fields.custom_field_<id>.value`;
// WRITES go as flat project properties (`project.custom_field_<id> = <id|string>`),
// never nested — confirmed against a real Power Automate flow that hit this
// exact trap on 2026-04-24. The PM field is the one exception to "bare scalar":
// its write value is itself an object, `{id: <fieldId>, user_ids: [<procoreUserId>]}`
// — confirmed live in punch-worker's syncProjectManagerForDepartment, NOT the same
// shape as customer/poNumber above.
// ---------------------------------------------------------------------------
export const PROCORE_CUSTOM_FIELDS = {
  customer: 73165,
  poNumber: 562949953929326,
  currency: 562949953942386,
  pm: 562949953962855,
  paymentTerms: 562949953933248, // CONFIRMED label "Payment Terms" via /custom_field_definitions/{id}
  fiscalYear: 562949954054370, // CONFIRMED label "Fiscal Year", same way — also the field LEDGER's dashboard reads
};

// CONFIRMED live 2026-10-07 — read off the currency field on two real projects
// (a CAD one and the one US project in the account). No multi-currency Procore
// setting is in use, so this is a label only, not a value this account expects
// to drive accounting behavior. LEDGER (2026-10-07): doesn't read this today,
// no push needed — just set it in Procore.
export const CURRENCY_OPTIONS = [
  { id: 562949954003313, name: "CAD $" },
  { id: 562949954003314, name: "USD $" },
];

// CONFIRMED live 2026-10-07 via the real options endpoint — found by web search,
// not guessed: GET /rest/v1.0/custom_field_definitions/{id}/custom_field_lov_entries
// (NOT in developers.procore.com's own reference nav; a Google result on
// "List Custom Field Lov Entries" surfaced it). This is the right way to read
// any lov_entry field's full option list — use it instead of inferring options
// from whatever a handful of sampled projects happen to have set, which is how
// the Fiscal Year discrepancy below was caught.
export const PAYMENT_TERMS_OPTIONS = [
  { id: 562949953943551, name: "Due On Receipt" },
  { id: 562949953943065, name: "Net 15" }, // Ben's default
  { id: 562949953943038, name: "Net 30" },
  { id: 562949953943037, name: "Net 45" },
  { id: 562949953943036, name: "Net 60" },
];

// NOT hardcoded, unlike CURRENCY_OPTIONS/PAYMENT_TERMS_OPTIONS above — Ben
// actively RELABELS these entries' names as part of an annual portfolio
// cleanup (2026-10-07: the id that meant "2027" became "Current", and the
// one that meant "Current" became "2026", so stale projects are easy to spot
// after a fiscal-year rollover). A snapshot here would silently go wrong
// every time that happens — this confused both HANDOFF and LEDGER on the
// very first check, since LEDGER had sampled before the relabel and HANDOFF
// probed after. Fetch live via fiscalYearOptionsPath and match "Current" by
// label at write time, never by a remembered id.
export const fiscalYearOptionsPath = (fieldId) => `/custom_field_definitions/${fieldId}/custom_field_lov_entries`;

// ---------------------------------------------------------------------------
// Project regions (Einbau branches) + timezones — for the gate's Region /
// Timezone tasks. Regions are live (confirmed by probe 2026-09-05:
// /companies/{co}/project_regions -> [{id, name:"Einbau GTA"}, ...]).
// Timezones have no useful endpoint — Rails' list, stored by name, same as
// punch-worker hardcodes.
// ---------------------------------------------------------------------------
export const REGIONS = {
  listPath: (companyId) => `/companies/${companyId}/project_regions`,
  version: "v1.0",
};

export const TIMEZONES = [
  "Pacific Time (US & Canada)",
  "Mountain Time (US & Canada)",
  "Saskatchewan",
  "Central Time (US & Canada)",
  "Eastern Time (US & Canada)",
  "Atlantic Time (Canada)",
  "Newfoundland",
];

// Rough state/province -> timezone default so the gate pre-fills it.
export const PROVINCE_TIMEZONE = {
  BC: "Pacific Time (US & Canada)",
  YT: "Pacific Time (US & Canada)",
  AB: "Mountain Time (US & Canada)",
  NT: "Mountain Time (US & Canada)",
  SK: "Saskatchewan",
  MB: "Central Time (US & Canada)",
  NU: "Central Time (US & Canada)",
  ON: "Eastern Time (US & Canada)",
  QC: "Eastern Time (US & Canada)",
  NB: "Atlantic Time (Canada)",
  NS: "Atlantic Time (Canada)",
  PE: "Atlantic Time (Canada)",
  NL: "Newfoundland",
};

// CONFIRMED live 2026-10-07 via GET /rest/v1.0/project_templates (a real,
// documented endpoint — not the generic project list, whose is_template
// filter is silently ignored same as its other filters). "Standard Project
// Template - Estimate" is Ben's chosen template for new HANDOFF projects —
// distinct from the company's plain default template (562949954018658,
// confirmed separately via the company settings endpoint).
const PROJECT_TEMPLATE_ID = 562949955171476;

// CONFIRMED live 2026-10-07 — read off project_type.id on a known Contract
// project via the single-project GET. The original guess sent the string
// "Contract" as `type`, a field Procore almost certainly just ignored.
const CONTRACT_TYPE_ID = 562949953543966;

// ---------------------------------------------------------------------------
// Project create + admin-field writes
// ---------------------------------------------------------------------------
export const PROJECT = {
  // TODO(sandbox): confirm POST /rest/v1.0/projects creates a Portfolio project
  // and which fields it accepts on create vs. only on a follow-up PATCH.
  // punch-worker PATCHes with body { company_id, project: {...} } against
  // /rest/v1.0/projects/{id}?company_id=... — assuming create takes the same
  // wrapper.
  createPath: () => `/projects`,
  patchPath: (projectId, companyId) => `/projects/${projectId}?company_id=${companyId}`,
  // Single-project GET — returns `departments`, `project_type`, full
  // `custom_fields`, etc. that the LIST endpoint omits (confirmed by probe
  // 2026-09-05; `?view=extended` on the list does NOT add them).
  getPath: (projectId, companyId) => `/projects/${projectId}?company_id=${companyId}`,
  version: "v1.0",

  // Field names below are from developers.procore.com's own Create Project
  // reference (2026-10-07) — not a guess. project_template_id and
  // project_type_id are real ids, not names/strings; PROJECT_TEMPLATE_ID is
  // confirmed (Ben: "Standard Project Template - Estimate"), CONTRACT_TYPE_ID
  // is still a placeholder — see the TODO on that constant below.
  buildCreatePayload({ companyId, name, projectNumber, projectType, stageId, timeline, address, totalValue }) {
    const project = {
      name,
      project_number: projectNumber || undefined,
      active: true,
      locale: "en-CA", // Ben: always English - Canada
    };
    if (PROJECT_TEMPLATE_ID) project.project_template_id = PROJECT_TEMPLATE_ID;
    if (stageId) project.project_stage_id = stageId; // CONFIRMED field name (writeback)
    if (projectType === "Contract" && CONTRACT_TYPE_ID) project.project_type_id = CONTRACT_TYPE_ID;
    if (timeline?.start_date) project.start_date = timeline.start_date; // CONFIRMED
    if (timeline?.end_date) project.completion_date = timeline.end_date; // CONFIRMED
    if (totalValue != null) project.total_value = totalValue;
    if (address?.street) project.address = address.street;
    if (address?.city) project.city = address.city;
    if (address?.state_code) project.state_code = address.state_code;
    if (address?.postal_code) project.zip = address.postal_code;
    // Always send a valid country_code alongside any other address field --
    // Procore rejects state_code outright when country_code is missing/bad.
    if (address?.street || address?.city || address?.state_code || address?.postal_code || address?.country_code) {
      project.country_code = normalizeCountryCode(address?.country_code);
    }
    return { company_id: companyId, project };
  },

  // CONFIRMED live (punch-worker's buildProcoreWriteback "address" case).
  // country_code normalized for the same reason as buildCreatePayload above --
  // Procore rejects state_code without a valid country_code alongside it.
  buildAddressPatch({ companyId, address }) {
    return {
      company_id: companyId,
      project: {
        address: address.street || undefined,
        city: address.city || undefined,
        state_code: address.state_code || undefined,
        zip: address.postal_code || undefined,
        country_code: address.street || address.city || address.state_code || address.postal_code || address.country_code
          ? normalizeCountryCode(address.country_code)
          : undefined,
      },
    };
  },

  // CONFIRMED live (punch-worker's buildProcoreWriteback "dates" case).
  buildTimelinePatch({ companyId, timeline }) {
    return {
      company_id: companyId,
      project: {
        start_date: timeline.start_date || undefined,
        completion_date: timeline.end_date || undefined,
      },
    };
  },

  // CONFIRMED: PO number is a custom field on this account (poNumber:text),
  // not a first-class project field — same wrapper punch-worker's writeback
  // uses. (Kickoff doc's "make it hard-required via Company Admin" bonus still
  // applies independently of this.)
  buildPoNumberPatch({ companyId, poNumber }) {
    return { company_id: companyId, project: { [`custom_field_${PROCORE_CUSTOM_FIELDS.poNumber}`]: poNumber } };
  },

  // CONFIRMED live (punch-worker buildProcoreWriteback "region" / "timezone").
  buildRegionPatch({ companyId, regionId }) {
    return { company_id: companyId, project: { project_region_id: Number(regionId) } };
  },
  buildTimezonePatch({ companyId, timezone }) {
    return { company_id: companyId, project: { time_zone: timezone } };
  },

  // All three lov_entry custom fields — flat scalar id, same shape as
  // buildPoNumberPatch, confirmed 2026-10-07/08 (currency/payment terms
  // options, fiscal year live-fetched — see procore-shapes.js's
  // CURRENCY_OPTIONS/PAYMENT_TERMS_OPTIONS/fiscalYearOptionsPath above).
  buildCurrencyPatch({ companyId, currencyId }) {
    return { company_id: companyId, project: { [`custom_field_${PROCORE_CUSTOM_FIELDS.currency}`]: Number(currencyId) } };
  },
  buildPaymentTermsPatch({ companyId, paymentTermsId }) {
    return { company_id: companyId, project: { [`custom_field_${PROCORE_CUSTOM_FIELDS.paymentTerms}`]: Number(paymentTermsId) } };
  },
  buildFiscalYearPatch({ companyId, fiscalYearId }) {
    return { company_id: companyId, project: { [`custom_field_${PROCORE_CUSTOM_FIELDS.fiscalYear}`]: Number(fiscalYearId) } };
  },

  // CONFIRMED (Ben, 2026-09-04): assignment is written via the project's
  // Department field, `department_ids: [id]`. The id comes from a person's
  // auth-worker department (see auth.js resolveHandoffActor / pm roster).
  // `departmentId` here is one of that list's numeric ids (resolved from the
  // curated HANDOFF `users` row for the chosen PM, not typed free-form).
  buildAssignedPmPatch({ companyId, departmentId }) {
    return { company_id: companyId, project: { department_ids: [Number(departmentId)] } };
  },

  // Full project list for workload aggregation. NOTE (probe 2026-09-05): the
  // list response carries id / active / project_stage / start_date /
  // completion_date / total_value / custom_fields — but NOT `departments`.
  // assignment.js must hydrate `departments` per project via getPath() (the
  // single GET) before extractPm() returns anything.
  listPath: () => `/projects`,

  // CONFIRMED shape (probe 2026-09-05): `project.departments` is an ARRAY of
  // {id, name} — e.g. [{"id":562949953498534,"name":"Scot Carter-Nichols"}].
  // Only present on the single GET.
  // Einbau's admin-page UI is single-select in practice, so the first entry is
  // treated as *the* responsible department/PM. extractPm returns the id as a
  // string to line up with pm_affinity / pm_workload_cache / users without a
  // repeated Number()/String() dance.
  extractPm(project) {
    const first = (project.departments || [])[0];
    return first ? String(first.id) : null;
  },
  extractPmName(project) {
    return (project.departments || [])[0]?.name || null;
  },
  // CONFIRMED (probe 2026-09-05): `total_value` is a top-level field, a STRING
  // ("3840.0"). Number() handles it.
  extractValue(project) {
    return Number(project.total_value ?? project.original_contract_value ?? 0) || 0;
  },
  // CONFIRMED (punch-worker's buildProcoreChecklist "dates" case).
  extractTimeline(project) {
    return { start_date: project.start_date || null, end_date: project.completion_date || project.end_date || null };
  },
  // CONFIRMED (probe 2026-09-05): both `project_stage: {id, name}` and a flat
  // `stage` string come back on the list AND the single GET.
  extractStage(project) {
    return project.project_stage?.name || project.stage || null;
  },
  // The project's Emails-tool inbound address — estimators forward tender
  // correspondence here. Seen on the single-project GET as `inbound_email` /
  // `inbound_email_address`.
  extractInboundEmail(project) {
    return project?.inbound_email_address || project?.inbound_email || null;
  },
};

// ---------------------------------------------------------------------------
// Company / Project Directory (the "Customer" gate task)
// ---------------------------------------------------------------------------
export const DIRECTORY = {
  // /vendors holds EVERY company in the Directory (customers, subs, Einbau
  // itself) — there is no separate customers endpoint. CONFIRMED 200 by probe
  // 2026-09-05 (returns {id, address, authorized_bidder, bidding:{...}, ...}).
  listVendorsPath: (companyId) => `/vendors?company_id=${companyId}`,
  version: "v1.0",

  // TODO(sandbox): confirm that creating a company at the PROJECT Directory
  // level cascades to the Company Directory in one write (kickoff Question #6;
  // INTAKE observed this empirically). Endpoint + wrapper to confirm.
  createProjectDirectoryCompanyPath: (projectId) => `/projects/${projectId}/vendors`,

  buildDirectoryCompany(customer) {
    return {
      vendor: {
        name: customer.name,
        company: customer.name,
        is_active: true,
        ...(customer.address
          ? {
              address: customer.address.street,
              city: customer.address.city,
              state_code: customer.address.state_code,
              zip: customer.address.postal_code,
              country_code: customer.address.country_code,
            }
          : {}),
      },
    };
  },

  // CONFIRMED: "Customer" is custom_field_73165 on this account (a Directory
  // vendor id), matching the kickoff doc's guess that it's a real Directory
  // reference dressed up as a custom field, not free text. Same wrapper
  // punch-worker's writeback uses.
  buildCustomerPatch({ companyId, directoryId }) {
    return { company_id: companyId, project: { [`custom_field_${PROCORE_CUSTOM_FIELDS.customer}`]: directoryId } };
  },
};

// ---------------------------------------------------------------------------
// Documents (PO document upload)
// ---------------------------------------------------------------------------
export const DOCUMENTS = {
  // punch-worker reads the project's top-level Documents folders here.
  listPath: (projectId) => `/projects/${projectId}/documents`,
  version: "v1.0",
  // TODO(sandbox): confirm the multipart upload endpoint + which folder PO docs
  // belong in. punch-worker's PO-on-file checklist item looks in a folder named
  // "03 Quotes-P.O".
  PO_FOLDER_NAME: "03 Quotes-P.O",
  uploadPath: (projectId) => `/projects/${projectId}/files`,
};

// ---------------------------------------------------------------------------
// Email / Correspondence — VERIFY ONLY. HANDOFF does not push tender emails
// into Procore (Ben, 2026-09-08): the estimator forwards them to the project's
// inbound address after creation, and HANDOFF just confirms they arrived.
// ---------------------------------------------------------------------------
export const EMAIL_TOOL = {
  // Proven live in punch-worker (note the SINGULAR "project" in the path, and
  // the required topic_type/topic_id pair).
  listPath: (projectId) =>
    `/project/${projectId}/email_communications/emails?topic_type=project&topic_id=${projectId}`,
  version: "v1.0",

  countFromList(data) {
    return Array.isArray(data?.emails) ? data.emails.length : 0;
  },
};

// ---------------------------------------------------------------------------
// Project-level Estimating tool: proposals + the cost/margin/hours summary.
//
// RESOLVED 2026-10-01 via Procore API Support (not a probe guess — official,
// documented, and Ben's account was specifically granted public access to the
// summary endpoint, which was previously private beta). Every earlier guess
// against bid_board_projects/{id} 404'd because this lives under the real
// Portfolio project_id, not the bid id — only reachable AFTER create.js has
// run (matches scope_summary already being post_creation in checklist.js, so
// no flow change needed).
//
// Chain: list proposals for the project -> find is_primary -> that proposal
// already carries scope_of_work/inclusions/exclusions/notes directly (real
// estimator-authored scope text, not something to infer) -> /summary on that
// same proposal id for the cost/margin/hours breakdown.
//
// CONFIRMED live 2026-10-01 against a real Portfolio project/proposal (not one
// HANDOFF created — HANDOFF hasn't completed a real create yet, every project
// row is still status:'gate'; tested via /admin/procore-probe against an
// existing project instead). Both proposals and summary shapes below are the
// real response, not the reference-page guess.
// ---------------------------------------------------------------------------
// CORRECTED 2026-10-30: every path below is company-scoped
// (`/companies/{companyId}/projects/{projectId}/estimating/...`) — the bare
// `/projects/{id}/estimating/...` form every path used to build 404s. Caught
// chasing Ben's labour-budget question (below) and confirmed against a real
// project (KPS Costco #1790, project 562949955397029) AND via the LEDGER
// session's own working client, which had the company prefix right from the
// start. This was a live bug: gate.js's draftScopeSummary context-fetch and
// brief.js's loadEstimateSummary had BOTH been silently 404ing since they were
// written — brief.js additionally called summaryPath with projectId alone,
// never passing a proposalId at all. Both call sites now resolve companyId +
// the primary proposal id first, same as gate.js already did for the proposal
// itself.
export const ESTIMATING = {
  version: "v2.0",

  // CONFIRMED live 2026-11-04 (Ben caught a real project's estimate_totals
  // reading all zero -- "the estimate isn't on this project"): the real won
  // estimate lives on the Bid Board record for its whole life and is NEVER
  // carried onto the project create.js creates. That create is a plain
  // POST /projects (see PROJECT.createPath below) -- NOT Procore's own "Push
  // to Portfolio" action, which has no public API equivalent (confirmed by
  // research 2026-11-04: bid_board_projects.project_id is read-only, set only
  // by that UI-only action). The project HANDOFF creates gets its OWN blank
  // "Original Estimate" proposal stub instead, seeded by PROJECT_TEMPLATE_ID
  // -- same name, total: 0, zero line items, easy to mistake for the real one
  // (that's exactly what tripped this up). The fix is bidProposalsPath /
  // bidSummaryPath / bidLineItemsPath below, scoped to source_bid_id -- the
  // ACTUAL estimate, reachable from the moment the bid is Awarded (even
  // pre-creation, no project needed at all). gate.js / brief.js use these.
  bidProposalsPath: (companyId, bidId) => `/companies/${companyId}/estimating/bid_board_projects/${bidId}/proposals`,
  bidSummaryPath: (companyId, bidId, proposalId) =>
    `/companies/${companyId}/estimating/bid_board_projects/${bidId}/proposals/${proposalId}/summary`,
  bidLineItemsPath: (companyId, bidId, proposalId) =>
    `/companies/${companyId}/estimating/bid_board_projects/${bidId}/proposals/${proposalId}/line_items`,

  // Project-scoped variants -- kept for whatever gets added directly on the
  // real project post-creation (e.g. a CHANGE_ORDER-type proposal logged
  // against the live project, not the original bid). NOT where the original
  // won estimate lives -- see the bid-scoped paths above for that.
  proposalsPath: (companyId, projectId) => `/companies/${companyId}/projects/${projectId}/estimating/proposals`,

  summaryPath: (companyId, projectId, proposalId) =>
    `/companies/${companyId}/projects/${projectId}/estimating/proposals/${proposalId}/summary`,

  // CONFIRMED live by the LEDGER session, 2026-10-21 (not HANDOFF's own probe —
  // relayed here since it directly answers this file's own "deeper scope-draft
  // context" TODO). /summary above is settings only (markup/waste/tax RATES,
  // all zero on every sample seen) — THIS is where the real dollars are. Each
  // line item carries item_cost, item_sales, labor_cost, labor_sales;
  // Σ(item_sales+labor_sales) across all lines matches proposal.total exactly
  // (checked against two real projects). Margin = (sales - cost) / sales.
  // Not wired into draftScopeSummary yet — real feature work (what to show a
  // PM, how much cost/margin detail belongs in an AI-generated brief), not a
  // one-line add. Flagged back to Ben rather than built unprompted.
  //
  // FULL shape CONFIRMED 2026-10-30 (chasing Ben's labour-budget question —
  // see directory.js's sibling labour-budget work): {id, type ("COUNT"...),
  // takeoff_quantity, quantity, item_cost, item_sales, labor_cost, labor_sales,
  // profit, name, group_id, labor_factor, tag, cost_item:{id, type ("LABOR"...),
  // name, unit, unit_labor, unit_labor_rate, unit_cost, color, catalog_id, ...}}.
  // Two things this settles:
  //   1. NO cost_code / cost_code_name field anywhere on the line OR cost_item.
  //      Procore's Estimating tool doesn't carry CSI-style cost codes at all —
  //      that's a dead end, not a field-name guess to keep hunting for. (The
  //      "Budget Code" column on a Bid-Board-stage Excel estimate export is a
  //      DIFFERENT, Bid-Board-only artifact — not reachable from this API.)
  //   2. `quantity` (NOT `takeoff_quantity`, which was 0 on every line seen) IS
  //      the exact total labor hours for a LABOR-type line whose cost_item.unit
  //      is "HOURS" — confirmed exactly, not derived: quantity *
  //      cost_item.unit_labor_rate === labor_cost on every line checked.
  lineItemsPath: (companyId, projectId, proposalId) =>
    `/companies/${companyId}/projects/${projectId}/estimating/proposals/${proposalId}/line_items`,

  // CONFIRMED live 2026-10-30 — a bare GET, no further sub-id. -> {data:
  // [{id, name, item_cost, item_sales, labor_cost, labor_sales, profit,
  // multiplier, pricing_override, notes, updated_at}]}. Resolves each line
  // item's group_id to a human name. On the one project checked, every line
  // shared a single "Default Group" — the real area/fixture-level breakdown
  // that a labour budget wants lives on each LINE's own `name` (e.g. "Bakery
  // Freezer", "Bakery Cooler"), not the group. Don't assume groups are always
  // meaningfully split; check per-project.
  lineItemGroupsPath: (companyId, projectId, proposalId) =>
    `/companies/${companyId}/projects/${projectId}/estimating/proposals/${proposalId}/line_item_groups`,

  // Aggregates a full line_items array (pull every page via lineItemsPath +
  // procoreFetchAll) into the numbers gate.js's draftScopeSummary actually
  // wants: total labor hours (not a Procore field -- derived per-line, same
  // rule the labour-budget work confirmed) plus cost/sales/margin using the
  // Σ(item_sales+labor_sales) === proposal.total identity documented above.
  // Hours: a LABOR-type/HOURS-unit line's `quantity` IS the hours directly;
  // any other line (a PART/MATERIAL-type cost item with its own embedded
  // labor rate) derives hours as takeoff_quantity * unit_labor / 60 when
  // labor_time_unit is HOURS (unit_labor is minutes-per-unit in that case --
  // confirmed 2026-10-30 against a real line: 509.030706 * 9.6 / 60 = 81.44,
  // exactly matching Procore's own "Total Labor Time" for that line).
  aggregateLineItems(items) {
    let hours = 0;
    let cost = 0;
    let sales = 0;
    for (const li of items || []) {
      const ci = li.cost_item || {};
      if (ci.type === "LABOR" && ci.unit === "HOURS") {
        hours += Number(li.quantity) || 0;
      } else if (ci.labor_time_unit === "HOURS" && typeof ci.unit_labor === "number") {
        hours += ((Number(li.takeoff_quantity) || 0) * ci.unit_labor) / 60;
      }
      cost += (Number(li.item_cost) || 0) + (Number(li.labor_cost) || 0);
      sales += (Number(li.item_sales) || 0) + (Number(li.labor_sales) || 0);
    }
    return {
      total_labor_hours: Math.round(hours * 100) / 100,
      total_cost: Math.round(cost * 100) / 100,
      total_sales: Math.round(sales * 100) / 100,
      margin: sales > 0 ? Math.round(((sales - cost) / sales) * 1000) / 1000 : null,
    };
  },

  // data: the array of proposals, each e.g. {id, name, type, is_primary, total,
  // scope_of_work, inclusions, exclusions, notes, quote_nr, updated_at}.
  // type is "ESTIMATE" | "CHANGE_ORDER" — only ESTIMATE-type proposals are
  // candidates for "the" primary scope.
  findPrimaryProposal(data) {
    const list = Array.isArray(data?.data) ? data.data : [];
    return list.find((p) => p.is_primary) || null;
  },

  // data: {data: {waste, margin, tax: each {material,labor,equipment,subcontractor,
  // travel}, labor_cost, labor_factor, markups: [{id,name,value,value_type,stage,...}]}}.
  // NOT a rolled-up totals dashboard — the Estimate Total dollar figure is on the
  // proposal itself (proposal.total), not here. This is the markup/waste/tax RATE
  // structure (e.g. a "Bonding" or "Overhead" markup's percent), per cost category.
  // Real response seen (2026-10-01) had every rate at 0 and two LEGACY_-prefixed
  // markup types — may be an old estimate using a legacy markup model; re-check
  // against a newer one if the shape ever looks inconsistent.
  parseSummary(data) {
    const d = data?.data || {};
    return {
      labor_cost: d.labor_cost ?? null,
      labor_factor: d.labor_factor ?? null,
      waste: d.waste || null,
      margin: d.margin || null,
      tax: d.tax || null,
      markups: (d.markups || [])
        .filter((m) => m.name)
        .map((m) => ({ name: m.name, value: m.value, value_type: m.value_type })),
    };
  },
};

// ---------------------------------------------------------------------------
// Budget — a DIFFERENT Procore tool from Estimating, populated only after
// someone manually runs "Export > Budget Template" from the Estimating tool
// (Ben, 2026-11-05 -- an existing step Ben/a PC already does, not new). Unlike
// the Estimating API, this surface DOES carry Budget Code + its plain-language
// name, together, per line -- CONFIRMED live 2026-11-05 against the real
// PharMed project after running that export:
//   {quantity, unit_cost, uom, original_budget_amount,
//    wbs_code: {id, flat_code, description}}
// flat_code is the Budget Code (e.g. "49-01-05-05.L"), description is its
// plain-language name (e.g. "Millwork Install.Labor") -- exactly the two
// fields the Estimating API has never had. This is what checklist.js's
// build_budget task verifies against, and what the Labour Budget generator
// reads once that task is confirmed.
// ---------------------------------------------------------------------------
export const BUDGET = {
  version: "v2.0",
  lineItemsPath: (companyId, projectId) => `/companies/${companyId}/projects/${projectId}/budget_line_items`,

  // Splits a wbs_code into its optional sub-job prefix and the rest. flat_code
  // is dot-joined [sub_job_code?, cost_code, cost_type?] per Procore's WBS
  // primer ("budget code is limited to three segments: sub job, cost code,
  // cost type") -- cost_code's own hierarchy uses hyphens, never dots, so this
  // split is structural, not a guess.
  //
  // Real names for those codes come from the live Sub Jobs / Cost Codes
  // catalogs (CATALOG below, Ben 2026-12-01 -- "you're not reading the sub
  // jobs from the project") when `catalogs` is supplied. Without a catalog hit
  // this degrades to parsing wbs_code.description's own dot-joined text (the
  // original approach, confirmed live on two projects for the no-sub-job case;
  // the sub-job-prefixed case there was inferred from a CSV, never confirmed
  // live) -- so a catalog fetch failure or miss degrades gracefully instead of
  // breaking.
  splitSubJob(wbsCode, catalogs = {}) {
    const flat = wbsCode?.flat_code || "";
    const desc = wbsCode?.description || "";
    // Site crews don't need the Labor/Material suffix segment either (Ben,
    // 2026-11-27) -- only drop it when it looks like one (a short letter
    // code, e.g. "L"), never a real code's own last segment.
    const dropSuffix = (parts) => (parts.length > 1 && /^[A-Za-z]{1,2}$/.test(parts[parts.length - 1]) ? parts.slice(0, -1) : parts);
    const flatParts = dropSuffix(flat.split("."));
    const subJobCode = flatParts.length >= 2 && catalogs.subJobsByCode?.has(flatParts[0]) ? flatParts[0] : null;
    const budgetCode = (subJobCode ? flatParts.slice(1) : flatParts).join(".");
    const resolvedCostCode = catalogs.costCodesByCode?.get(budgetCode) || null;

    if (subJobCode || resolvedCostCode) {
      return {
        sub_job: subJobCode ? catalogs.subJobsByCode.get(subJobCode) : null,
        // Site crews reference the code+name pair as one unit -- same as
        // Procore's own cost-code picker ("49-03-01-01-04 - Kitchen Island")
        // and the Budget tool's own display (Ben, 2026-12-03) -- not the code
        // alone with the name buried in a separate column.
        budget_code: resolvedCostCode ? `${budgetCode} - ${resolvedCostCode}` : budgetCode,
        description: resolvedCostCode || desc,
      };
    }

    // Fallback: no catalogs supplied, or neither resolved against them --
    // parse wbs_code.description's own text the original way. Re-derive
    // budget_code off this path's own hasSubJob (text-based), not the
    // catalog-based subJobCode above, which was null here.
    const descParts = desc.split(".");
    const hasSubJob = flatParts.length >= 2 && descParts.length >= 3;
    return {
      sub_job: hasSubJob ? descParts[0].trim() : null,
      budget_code: hasSubJob ? flatParts.slice(1).join(".") : budgetCode,
      description: hasSubJob ? descParts.slice(1).join(".").trim() : desc,
    };
  },

  // Hours a field crew can clock against -- only uom "hours" lines carry a
  // labor-hours budget, rounded DOWN to the nearest 15 min (Ben's original
  // spec, 2026-11-02).
  roundHoursDown(quantity) {
    return Math.floor((Number(quantity) || 0) * 4) / 4;
  },

  // Raw budget_line_items -> the Labour Budget's shape:
  // [{sub_job, items: [{description, budget_code, quantity, uom, hours}]}]
  // Insertion order preserved (first-seen sub job first); sub-job-less items
  // collected under sub_job: null.
  groupLineItems(items, catalogs) {
    const order = [];
    const groups = new Map();
    for (const li of items || []) {
      const { sub_job, budget_code, description } = BUDGET.splitSubJob(li.wbs_code, catalogs);
      if (!groups.has(sub_job)) {
        groups.set(sub_job, []);
        order.push(sub_job);
      }
      const uom = li.uom || "";
      groups.get(sub_job).push({
        description,
        budget_code,
        quantity: Number(li.quantity) || 0,
        uom,
        hours: uom.toLowerCase() === "hours" ? BUDGET.roundHoursDown(li.quantity) : null,
      });
    }
    return order.map((sub_job) => ({ sub_job, items: groups.get(sub_job) }));
  },
};

// ---------------------------------------------------------------------------
// Sub Jobs / Cost Codes catalogs -- flat v1.0 endpoints, project-scoped via a
// project_id query param (not the nested /companies/.../projects/... path
// BUDGET's v2.0 endpoint uses). Confirmed live and already in production use
// in punch-worker's budget-boilerplate feature (src/index.js,
// fetchProcoreCostCodes) for cost_codes; sub_jobs is the matching resource
// for resolving a WBS flat_code's leading segment into the sub job's real
// name instead of guessing from estimate/description text (Ben, 2026-12-01).
// Build the lookup maps once per project and pass them into
// BUDGET.groupLineItems/splitSubJob.
// ---------------------------------------------------------------------------
export const CATALOG = {
  version: "v1.0",
  costCodesPath: () => `/cost_codes`,
  subJobsPath: () => `/sub_jobs`,

  // cost_codes rows carry the code under full_code (e.g. "49-03-04-01-14")
  // and the plain-language name under name -- keyed defensively in case a
  // live row ever uses code/description instead.
  costCodesByCode(rows) {
    const map = new Map();
    for (const c of rows || []) {
      const code = c.full_code || c.code;
      const name = c.name || c.description;
      if (code && name) map.set(String(code), name);
    }
    return map;
  },

  // sub_jobs rows carry the WBS leading-segment code under code (e.g. "01")
  // and the real sub job name under name (e.g. "Floor 2").
  subJobsByCode(rows) {
    const map = new Map();
    for (const s of rows || []) {
      if (s.code && s.name) map.set(String(s.code), s.name);
    }
    return map;
  },
};

// ---------------------------------------------------------------------------
// Resource Planning (first startup task)
//
// CORRECTED 2026-10-01 from punch-worker's proven live code — the original
// guess here (a "request" with start/end dates + notes posted to
// /resource_planning/requests) was wrong on every count. There is no
// "request" concept in Resource Planning at all. What actually exists, and
// is proven live in punch-worker's setRpProjectManager/fetchRpPersonByName:
//
// - RP is a distinct API namespace on the SAME host/auth as the rest of
//   Procore (`${PROCORE_API_BASE}/rest/v1.0/workforce-planning/v2`) — no new
//   credential needed, but every call needs the Procore-Company-Id header
//   (same as elsewhere).
// - RP has its OWN "people" roster, with no shared id against Procore
//   Directory users or the Department dropdown HANDOFF's assignment step
//   already uses. Resolving a PM to their RP person_id means fetching
//   `/companies/{co}/people` (confirmed: ~850 people company-wide incl. every
//   subcontractor crew, flat first_name/last_name, NOT paginated, NOT safe to
//   query-filter by name — exact-match only, and real records have real mess
//   like a trailing space in "Chris Hong"'s first_name) and token-matching
//   client-side, same as punch-worker's fetchRpPersonByName.
// - Assigning a PM is a ROLE, not a request: POST
//   `/companies/{co}/projects/{rpProjectId}/roles` with
//   `{person_id, job_title_id}`. RP_PROJECT_MANAGER_JOB_TITLE_ID below is
//   confirmed stable company-wide (verified across two different people's
//   live assignments).
// - No update endpoint — only add/remove. Changing the PM means DELETE the
//   existing role (`/companies/{co}/projects/{rpProjectId}/roles/{roleId}`,
//   requires the role's own id, not just person_id) then POST the new one.
// - The RP project itself isn't the same id as the Portfolio project —
//   resolve it via `GET /companies/{co}/projects?project_number=<num>`.
//
// Per Ben (2026-10-01): this is NOT the same thing as an actual Resource
// Planning staffing/timeline "request" — that's a separate, genuinely
// different feature neither punch-worker nor HANDOFF has ever touched, still
// a real unknown if HANDOFF ever wants it. What's below is specifically the
// "assign the PM, make the project sortable/searchable by them" sync — now
// wired into assignment.js's confirmAssignment (see pm-sync.js) alongside
// HANDOFF's existing Department-field write.
//
// version is deliberately the FULL suffix after /rest/ — procoreFetch builds
// its URL as `${PROCORE_API_BASE}/rest/${version}${path}`, so passing
// "v1.0/workforce-planning/v2" as `version` lands on the right host without
// procoreFetch needing to know RP is a distinct namespace.
// ---------------------------------------------------------------------------
export const RESOURCE_PLANNING = {
  version: "v1.0/workforce-planning/v2",

  projectManagerJobTitleId: "0351bdff-91e1-4847-945b-b524a61a37eb",

  peoplePath: (companyId) => `/companies/${companyId}/people`,
  projectByNumberPath: (companyId, projectNumber) => `/companies/${companyId}/projects?project_number=${encodeURIComponent(projectNumber)}`,
  rolesPath: (companyId, rpProjectId) => `/companies/${companyId}/projects/${rpProjectId}/roles`,
  roleByIdPath: (companyId, rpProjectId, roleId) => `/companies/${companyId}/projects/${rpProjectId}/roles/${roleId}`,
};

// Distinct from Resource Planning entirely — Procore's native Project Team/
// Directory widget. Proven live in punch-worker's setProcoreProjectManagerRole.
// Company-wide endpoint (no company_id in the path, comes via the
// Procore-Company-Id header), project scoped via a query param. Same no-update,
// add/delete-only shape as RP. `role` is a plain company-configured name
// STRING, not an id — "Project Manager" confirmed as the right one to target
// (distinct from "Operations Manager", which shows up pre-populated with Ben
// on every project seen so far — some default/template assignment, unrelated).
export const PROJECT_ROLES = {
  version: "v1.0",
  listPath: (procoreProjectId) => `/project_roles?project_id=${procoreProjectId}`,
  createPath: () => `/project_roles`,
  deletePath: (roleId, procoreProjectId) => `/project_roles/${roleId}?project_id=${procoreProjectId}`,
};

// ---------------------------------------------------------------------------
// Linked source-estimate rename (SCOUT "Link Records" pattern)
// ---------------------------------------------------------------------------
export const ESTIMATE_RENAME = {
  // TODO(sandbox): once a PO number is captured, rename the source estimate
  // record(s). SCOUT keeps the NetSuite Opportunity and the Procore Bid Board
  // entry linked (PATCHes the Procore Bid ID back to NetSuite once both exist) —
  // this rename must update BOTH, not just one, or it reintroduces the drift
  // SCOUT's linking was built to prevent. NetSuite leg goes through
  // netsuite-worker; verify it has a working service-key path first.
  bidBoardPatchPath: (companyId, bidId) =>
    `/companies/${companyId}/estimating/bid_board_projects/${bidId}`,
  version: "v2.0",
  buildRenamedTitle(originalName, poNumber) {
    return `${originalName} — PO ${poNumber}`;
  },
};
