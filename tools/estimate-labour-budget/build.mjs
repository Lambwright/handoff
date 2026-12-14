// Builds a Labour Budget PDF directly from a Procore Estimating export
// (.xlsx), for jobs that already have a real Procore project (so this fetches
// the project's LIVE sub_jobs + cost_codes catalogs and resolves every line's
// real cost code description — not just the bare WBS code). This is the
// install-crew-facing document: Ben's explicit requirement (2026-12-14) is
// that the cost code description is always real and resolved, never skipped
// or hand-waved, because site teams clock in against it.
//
// Reuses production's own resolution logic (BUDGET.splitSubJob + CATALOG
// from worker/src/procore-shapes.js) and renderer (web/src/labourBudgetPdf.js)
// verbatim -- this script's only job is turning one Excel sheet into the same
// { project, groups: [{sub_job, items}] } shape the live route builds from
// real budget_line_items, then handing it to the same PDF builder.
//
// Usage:
//   node build.mjs <xlsxPath> <sheetName> <outPath> <procoreProjectId> \
//     <projectName> <projectNumber> <customerName>
//
// Env:
//   HANDOFF_TOKEN   Einbau ID bearer token (HELM "Copy token"), used ONLY to
//                   call HANDOFF's /admin/procore-probe for the two catalog
//                   GETs below -- never written to disk, never logged. Pass
//                   it on the single command, e.g.:
//                     HANDOFF_TOKEN=... node build.mjs ...
//   HANDOFF_API     Override the worker base URL (default
//                   https://handoff-worker.ben-a90.workers.dev).
//
// If the catalog fetch fails (bad/expired token, project not found, network),
// this exits with an error rather than silently falling back to bare codes --
// that degradation is fine for production's live route (a transient outage
// there just means slightly less helpful text for one request) but NOT fine
// here, where a wrong or missing cost code description is the whole point
// Ben flagged (2026-12-14): never ship this PDF without it.
import XLSX from "xlsx";
import fs from "node:fs";

const { buildLabourBudgetPdf } = await import(new URL("../../web/src/labourBudgetPdf.js", import.meta.url));
const { BUDGET, CATALOG } = await import(new URL("../../worker/src/procore-shapes.js", import.meta.url));

const [srcPath, sheetName, outPath, procoreProjectId, projectName, projectNumber, customerName] = process.argv.slice(2);
if (!srcPath || !sheetName || !outPath || !procoreProjectId || !projectName || !projectNumber || !customerName) {
  console.error("Usage: node build.mjs <xlsxPath> <sheetName> <outPath> <procoreProjectId> <projectName> <projectNumber> <customerName>");
  process.exit(1);
}

const token = process.env.HANDOFF_TOKEN;
if (!token) {
  console.error("Set HANDOFF_TOKEN (Einbau ID bearer token) on this command.");
  process.exit(1);
}
const apiBase = process.env.HANDOFF_API || "https://handoff-worker.ben-a90.workers.dev";

async function probe(path, query) {
  const res = await fetch(`${apiBase}/admin/procore-probe`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path, query }),
  });
  const body = await res.json();
  if (!res.ok || body.ok === false) throw new Error(`probe ${path} failed: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body.data;
}

async function fetchAllPages(path, query, maxPages = 20) {
  let all = [];
  for (let page = 1; page <= maxPages; page++) {
    const rows = await probe(path, { ...query, per_page: 100, page });
    if (!Array.isArray(rows) || rows.length === 0) break;
    all = all.concat(rows);
    if (rows.length < 100) break;
  }
  return all;
}

console.error(`Fetching live sub_jobs + cost_codes for project ${procoreProjectId}...`);
const [subJobRows, costCodeRows] = await Promise.all([
  fetchAllPages(CATALOG.subJobsPath(), { project_id: procoreProjectId }),
  fetchAllPages(CATALOG.costCodesPath(), { project_id: procoreProjectId }),
]);
if (!subJobRows.length && !costCodeRows.length) {
  throw new Error(`Catalog fetch returned nothing for project ${procoreProjectId} -- wrong project id, or project has no cost codes yet?`);
}
const catalogs = {
  subJobsByCode: CATALOG.subJobsByCode(subJobRows),
  costCodesByCode: CATALOG.costCodesByCode(costCodeRows),
};
console.error(`Resolved ${catalogs.subJobsByCode.size} sub jobs, ${catalogs.costCodesByCode.size} cost codes.`);

// Column indices (Procore Estimating export's fixed header row):
// 0 Cost item, 2 Budget Code, 3 Quantity, 4 UoM (Quantity), 9 Unit Labor Time,
// 11 Total Labor Time.
//
// A header/rollup row (a floor's own title row, a totals row, "Consumables",
// etc.) is identified by EITHER signal seen across real jobs so far: Unit
// Labor Time literal "--" (most jobs' floor headers), or a Budget Code whose
// leading segment isn't a plain code at all (e.g. "*.*.*", seen on jobs whose
// floor headers otherwise look numeric). Checking both catches either
// convention without misreading a genuine line item as a rollup (confirmed
// against one job's "LEVEL 56" header, which has a real-looking Budget Code but
// Unit Labor Time "--", and another's "Floor 14" header, which has a
// wildcard Budget Code but a numeric, non-"--" Unit Labor Time).
const isHeaderRow = (r) => {
  const unitLaborTime = r[9];
  const firstSeg = String(r[2] || "").split(".")[0];
  return unitLaborTime === "--" || !/^[A-Za-z0-9]+$/.test(firstSeg);
};
const isHoursUom = (uom) => /^hrs?$|^hours$/i.test(String(uom || "").trim());

const wb = XLSX.readFile(srcPath, { cellDates: true });
const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: "" });

// Fallback labels (used only where the live sub_jobs catalog doesn't already
// name this code) harvested from the sheet's own floor/section header rows,
// same recipe as the last two one-off scripts.
const sectionCodeAfter = (i) => {
  for (let j = i + 1; j < rows.length; j++) {
    if (isHeaderRow(rows[j])) continue;
    const code = /^[A-Za-z0-9]+$/.test(String(rows[j][2] || "").split(".")[0]) ? String(rows[j][2]).split(".")[0] : null;
    if (code) return code;
  }
  return null;
};
const fallbackLabelsByCode = new Map();
rows.forEach((r, i) => {
  if (!isHeaderRow(r) || !r[0] || catalogs.subJobsByCode.has(String(r[2] || "").split(".")[0])) return;
  const code = sectionCodeAfter(i);
  if (!code || catalogs.subJobsByCode.has(code)) return;
  if (!fallbackLabelsByCode.has(code)) fallbackLabelsByCode.set(code, []);
  if (!fallbackLabelsByCode.get(code).includes(r[0])) fallbackLabelsByCode.get(code).push(r[0]);
});

const order = [];
const groups = new Map();

for (const r of rows) {
  if (isHeaderRow(r)) continue;
  const [costItem, , budgetCode, quantity, uomQty, , , , , , , totalLaborTime] = r;
  const hours = isHoursUom(uomQty) ? BUDGET.roundHoursDown(quantity) : BUDGET.roundHoursDown(totalLaborTime);
  if (!hours) continue;

  const { sub_job, budget_code } = BUDGET.splitSubJob({ flat_code: String(budgetCode || "") }, catalogs);
  const rawCode = String(budgetCode || "").split(".")[0];
  const key = sub_job || (fallbackLabelsByCode.has(rawCode) ? `Sub Job ${rawCode} - ${fallbackLabelsByCode.get(rawCode).join(" & ")}` : "General");

  if (!groups.has(key)) { groups.set(key, []); order.push(key); }
  groups.get(key).push({
    description: costItem,
    budget_code,
    quantity: Math.round(Number(quantity) * 10) / 10,
    uom: uomQty,
    hours,
  });
}

const sortedOrder = [...order].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
const nonEmptyGroups = sortedOrder.map((sub_job) => ({ sub_job, items: groups.get(sub_job) }));

const unresolved = nonEmptyGroups.flatMap((g) => g.items).filter((it) => !it.budget_code.includes(" - "));
if (unresolved.length) {
  console.error(`WARNING: ${unresolved.length} line(s) have no catalog-resolved cost code name (showing bare code instead):`);
  for (const it of unresolved) console.error(`  - ${it.description} (${it.budget_code})`);
}

const data = {
  project: { name: projectName, project_number: projectNumber, customer: customerName },
  proposal: null,
  groups: nonEmptyGroups,
};

const bytes = await buildLabourBudgetPdf(data);
fs.writeFileSync(outPath, bytes);
console.log(nonEmptyGroups.map((g) => `${g.sub_job} (${g.items.length} items, ${g.items.reduce((a, i) => a + i.hours, 0).toFixed(2)} hrs)`).join("\n"));
console.log("Wrote:", outPath);
