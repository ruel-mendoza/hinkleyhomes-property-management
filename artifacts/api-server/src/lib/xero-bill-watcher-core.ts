/* eslint-disable @typescript-eslint/no-explicit-any */
// The Xero bill watcher's checks, digest and memory (lib/xero-bill-watcher.ts runs them):
// pure functions, ported unchanged from the n8n workflow "Hinkley Xero watcher: bill
// exception checks (read-only)". Tested in tests/xero-bill-watcher.test.mjs.

export const CONFIG = {
  lookbackHours: 48,
  propertyTrackingCategory: "Property",
  baseCurrency: "GBP",
  largeAmount: 1000,
  staleDays: 3,
  dueSoonDays: 3,
  dupWindowDays: 6,
  vatRates: [0, 0.05, 0.2],
  oldBillDays: 180,
  maxPages: 10,
  routeAStatuses: ["DRAFT", "SUBMITTED"],
};
export const PAGE_SIZE = 100;
export const DAY = 86400000;

export type Fetched = { tenantId: string; tenantName: string; query: "changed" | "unapproved"; invoices: any[] | null; error: string | null };
export type State = { lastRunByTenant: Record<string, string>; reported: Record<string, number>; billIndex: Record<string, any> };

// The n8n "Flatten bills and check" step, unchanged apart from types: normalise the bills,
// run the exception checks and work out what to remember. Pure; exported for the self-check.
export function checkBills(fetched: Fetched[], state: State, orgNames: string[], expected: number, now: number) {
  const reportedSeen = state.reported || {};
  const billIndex = state.billIndex || {};
  const num = (v: any) => (v === null || v === undefined || v === "" ? null : Number(v));
  const norm = (v: any) => String(v === null || v === undefined ? "" : v).toLowerCase().replace(/[^a-z0-9]/g, "");
  // Bill number for matching: ignore punctuation, a leading letter prefix and leading zeros, so INV-0042, inv42 and 42 match.
  const normNo = (v: any) => norm(v).replace(/^[a-z]+(?=\d)/, "").replace(/^0+(?=\d)/, "");
  const toDate = (s: any) => {
    if (!s) return null;
    const m = /\/Date\((-?\d+)/.exec(String(s));
    if (m) return new Date(Number(m[1]));
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  };
  const dayOf = (str: any, obj: any) => (str ? String(str).slice(0, 10) : toDate(obj) ? toDate(obj)!.toISOString().slice(0, 10) : "");
  const dayMs = (s: any) => { const t = s ? new Date(String(s).slice(0, 10) + "T00:00:00Z").getTime() : NaN; return isNaN(t) ? null : t; };
  const r2 = (n: number) => Math.round(n * 100) / 100;

  const orgWarning = orgNames.length !== expected ? "Xero returned " + orgNames.length + " connected organisations; expected " + expected + "." : "";

  const errors: { tenant: string; query: string; message: string }[] = [];
  const fetchState: Record<string, { tenant: string; name: string; query: string; bills: number; failed: boolean }> = {};
  const bills: Record<string, any> = {};
  for (const f of fetched) {
    const fk = f.tenantId + "|" + f.query;
    const st = (fetchState[fk] = fetchState[fk] || { tenant: f.tenantId, name: f.tenantName, query: f.query, bills: 0, failed: false });
    if (f.error || f.invoices === null) {
      st.failed = true;
      errors.push({ tenant: f.tenantName, query: f.query, message: f.error || "No invoice list returned" });
      continue;
    }
    st.bills += f.invoices.length;
    for (const inv of f.invoices) {
      const key = f.tenantId + "|" + inv.InvoiceID;
      if (!bills[key]) {
        const inclusive = String(inv.LineAmountTypes || "").toLowerCase() === "inclusive";
        bills[key] = {
          tenant_id: f.tenantId, company: f.tenantName, id: inv.InvoiceID, number: inv.InvoiceNumber || "",
          supplier: (inv.Contact && inv.Contact.Name) || "", status: inv.Status || "",
          date: dayOf(inv.DateString, inv.Date), due: dayOf(inv.DueDateString, inv.DueDate),
          total: num(inv.Total), subtotal: num(inv.SubTotal), tax: num(inv.TotalTax),
          currency: inv.CurrencyCode || "", reference: inv.Reference || "",
          has_attachments: inv.HasAttachments === true,
          updated: toDate(inv.UpdatedDateUTC) ? toDate(inv.UpdatedDateUTC)!.toISOString() : "",
          lines: (inv.LineItems || []).map((l: any) => {
            const amount = num(l.LineAmount);
            const taxAmt = num(l.TaxAmount);
            return {
              description: l.Description || "", amount, account: l.AccountCode || "",
              tax_type: l.TaxType || "", tax_amount: taxAmt,
              net: amount === null ? null : inclusive && taxAmt !== null ? amount - taxAmt : amount,
              tracking: (l.Tracking || []).map((t: any) => ({ name: t.Name || "", option: t.Option || "" })),
            };
          }),
          sources: [] as string[],
        };
      }
      if (!bills[key].sources.includes(f.query)) bills[key].sources.push(f.query);
    }
  }

  // A query that filled every page it was allowed may have more bills waiting: report it and don't move that
  // company's "checked up to" time forward, so the next run asks for the same window again.
  const changedOk = new Set<string>();
  for (const st of Object.values(fetchState)) {
    const truncated = !st.failed && st.bills >= CONFIG.maxPages * PAGE_SIZE;
    if (truncated) errors.push({ tenant: st.name, query: st.query, message: st.bills + " bills returned, the most " + CONFIG.maxPages + " pages allow. Some bills were not checked this run; they will be asked for again next run." });
    if (st.query === "changed" && !st.failed && !truncated) changedOk.add(st.tenant);
  }

  const propName = norm(CONFIG.propertyTrackingCategory);
  const orgNorm = new Set(orgNames.map(norm));
  const runSeen: Record<string, any> = {};
  const exceptions: any[] = [];
  const reportedUpdates: Record<string, number> = {};
  const indexUpdates: Record<string, any> = {};
  const bucket = Math.floor(now / (3 * DAY));
  const todayMs = dayMs(new Date(now).toISOString())!;

  const propsOf = (b: any) => Array.from(new Set(b.lines.map((l: any) => (l.tracking.find((t: any) => norm(t.name) === propName && t.option) || {}).option).filter(Boolean).map(norm))).sort() as string[];

  // Bills already known for the looser duplicate rule: earlier runs (memory) plus this run.
  const amountEntries = Object.keys(billIndex).filter((k) => k.indexOf("amt|") === 0).map((k) => billIndex[k]);
  const thisRun = Object.values(bills).filter((b: any) => b.total !== null && b.total !== 0).map((b: any) => ({ id: b.id, tenant_id: b.tenant_id, company: b.company, supplier_key: norm(b.supplier), total: r2(b.total), date: b.date, number: b.number, props: propsOf(b) }));

  for (const b of Object.values(bills) as any[]) {
    const flags: { code: string; severity: string; message: string }[] = [];
    const props = propsOf(b);
    // 1. Property on every line. Skipped for bills Route A already checks, since Route A emails those itself.
    if (b.lines.length && !CONFIG.routeAStatuses.includes(String(b.status || "").toUpperCase())) {
      const missing = b.lines.filter((l: any) => !l.tracking.some((t: any) => norm(t.name) === propName && t.option)).length;
      if (missing) flags.push({ code: "missing_property", severity: "high", message: missing + " of " + b.lines.length + ' lines have no "' + CONFIG.propertyTrackingCategory + '" tracking option.' });
    }
    // 2. Source document attached
    if (!b.has_attachments) flags.push({ code: "no_attachment", severity: "warn", message: "No invoice file is attached to this bill." });
    // 3. Currency
    if (b.currency && b.currency.toUpperCase() !== CONFIG.baseCurrency) flags.push({ code: "foreign_currency", severity: "warn", message: "Bill is in " + b.currency + ": keep out of the GBP payment batch." });
    // 4. Large amount
    if (CONFIG.largeAmount > 0 && b.total !== null && b.total >= CONFIG.largeAmount) flags.push({ code: "large_amount", severity: "warn", message: "Total " + b.total.toFixed(2) + " is at or above " + CONFIG.largeAmount + "." });
    // 5. Supplier is another group company
    if (b.supplier && orgNorm.has(norm(b.supplier)) && norm(b.supplier) !== norm(b.company)) flags.push({ code: "intercompany_counterparty", severity: "info", message: "Supplier is another group company: check the intercompany entry." });

    // 6a. Duplicate: same supplier, bill number (INV-0042 = 42) and total, in any company
    let exactDup = false;
    if (b.number && b.total !== null) {
      const dk = norm(b.supplier) + "|" + normNo(b.number) + "|" + b.total.toFixed(2);
      const seen = billIndex[dk] || runSeen[dk];
      if (seen && (seen.id !== b.id || seen.tenant_id !== b.tenant_id)) {
        exactDup = true;
        flags.push({ code: "possible_duplicate", severity: "high", message: "Same supplier, bill number and total already seen in " + (seen.company || "another bill") + (seen.number && seen.number !== b.number ? " (as " + seen.number + ")" : "") + "." });
      }
      if (!seen) { indexUpdates[dk] = { ts: now, id: b.id, tenant_id: b.tenant_id, company: b.company, number: b.number }; runSeen[dk] = indexUpdates[dk]; }
    }
    // 6b. Looser duplicate: same supplier and total within dupWindowDays, different bill number.
    //     Skipped when both bills name different properties (e.g. the same cleaning price for two flats).
    if (!exactDup && b.total !== null && b.total !== 0 && b.date) {
      const sk = norm(b.supplier), tot = r2(b.total), bMs = dayMs(b.date)!;
      const match = amountEntries.concat(thisRun).find((o: any) =>
        !(o.id === b.id && o.tenant_id === b.tenant_id) && o.supplier_key === sk && o.total === tot && o.date &&
        Math.abs(dayMs(o.date)! - bMs) <= CONFIG.dupWindowDays * DAY &&
        !(props.length && (o.props || []).length && props.join("|") !== (o.props || []).join("|")));
      if (match) flags.push({ code: "possible_duplicate_similar", severity: "warn", message: "Same supplier and total as bill " + (match.number || "(no number)") + " dated " + match.date + (match.company ? " in " + match.company : "") + ". Check it is not entered twice." });
      indexUpdates["amt|" + b.tenant_id + "|" + b.id] = { ts: now, id: b.id, tenant_id: b.tenant_id, company: b.company, supplier_key: sk, total: tot, date: b.date, number: b.number, props };
    }

    // 7. VAT
    if (b.subtotal !== null && b.tax !== null && b.total !== null && Math.abs(b.subtotal + b.tax - b.total) > 0.02) {
      flags.push({ code: "vat_totals_mismatch", severity: "warn", message: "Subtotal " + b.subtotal.toFixed(2) + " + VAT " + b.tax.toFixed(2) + " does not equal the total " + b.total.toFixed(2) + "." });
    }
    const oddVat = b.lines.filter((l: any) => {
      if (l.tax_amount === null || l.tax_amount === 0 || l.net === null) return false;
      if (l.net === 0) return true;
      const tol = Math.max(0.02, Math.abs(l.net) * 0.0025);
      return !CONFIG.vatRates.some((r) => Math.abs(l.tax_amount - l.net * r) <= tol);
    });
    if (oddVat.length) {
      const eg = oddVat[0];
      const pct = eg.net ? ((eg.tax_amount / eg.net) * 100).toFixed(1) + "%" : "VAT on a zero line";
      flags.push({ code: "vat_rate_unusual", severity: "warn", message: oddVat.length + " line(s) have VAT that is not " + CONFIG.vatRates.map((r) => Math.round(r * 100) + "%").join(", ") + " of the net amount (e.g. " + eg.tax_amount.toFixed(2) + " on " + (eg.net || 0).toFixed(2) + " = " + pct + "). Check the VAT was not typed over." });
    }

    // 8. Dates
    const dMs = dayMs(b.date), dueMs = dayMs(b.due);
    if (!b.date) flags.push({ code: "missing_bill_date", severity: "warn", message: "Bill has no date." });
    if (!b.due) flags.push({ code: "missing_due_date", severity: "warn", message: "Bill has no due date, so it will not show in due-date payment runs." });
    if (dMs !== null && dueMs !== null && dueMs < dMs) flags.push({ code: "due_before_bill_date", severity: "warn", message: "Due date " + b.due + " is before the bill date " + b.date + "." });
    if (dMs !== null && dMs > todayMs + DAY) flags.push({ code: "future_dated", severity: "warn", message: "Bill is dated " + b.date + ", in the future." });
    if (dMs !== null && CONFIG.oldBillDays > 0 && todayMs - dMs > CONFIG.oldBillDays * DAY) flags.push({ code: "old_bill", severity: "info", message: "Bill is dated " + b.date + ", more than " + CONFIG.oldBillDays + " days ago: check the date and that it has not been paid already." });

    // 9. Not approved yet (matters for the Monday payment batch)
    if (b.status === "DRAFT" || b.status === "SUBMITTED") {
      const upd = toDate(b.updated);
      if (upd && now - upd.getTime() > CONFIG.staleDays * DAY) flags.push({ code: "stale_unapproved", severity: "warn", message: "Waiting for approval for more than " + CONFIG.staleDays + " days (" + b.status + ")." });
      if (dueMs !== null && dueMs - now <= CONFIG.dueSoonDays * DAY) flags.push({ code: "due_soon_unapproved", severity: "high", message: "Due " + b.due + " and not yet approved." });
    }
    // Report each issue once per bill version (stale and due-soon repeat every 3 days)
    const fresh = [];
    for (const f of flags) {
      const repeat = f.code === "stale_unapproved" || f.code === "due_soon_unapproved" ? "|" + bucket : "";
      const rk = b.tenant_id + "|" + b.id + "|" + b.updated + "|" + f.code + repeat;
      if (!reportedSeen[rk]) { fresh.push(f); reportedUpdates[rk] = now; }
    }
    if (fresh.length) exceptions.push({ company: b.company, supplier: b.supplier, number: b.number, date: b.date, due: b.due, status: b.status, total: b.total, currency: b.currency, id: b.id, flags: fresh, link: "https://go.xero.com/AccountsPayable/View.aspx?invoiceID=" + b.id });
  }
  exceptions.sort((a, b) => (a.company || "").localeCompare(b.company || "") || (a.supplier || "").localeCompare(b.supplier || ""));

  return { orgCount: orgNames.length, orgWarning, billsChecked: Object.keys(bills).length, exceptions, errors, changedOk: Array.from(changedOk), reportedUpdates, indexUpdates, bills: Object.values(bills) };
}

// The n8n "Build digest email" step, unchanged.
export function digest(f: ReturnType<typeof checkBills>) {
  const esc = (v: any) => String(v === null || v === undefined ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const th = 'style="text-align:left;background:#f2f4f7;padding:6px 10px;border:1px solid #d0d5dd;white-space:nowrap;vertical-align:top"';
  const td = 'style="padding:6px 10px;border:1px solid #d0d5dd;vertical-align:top"';
  const tbl = 'style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px;margin-bottom:16px"';
  const colour: Record<string, string> = { high: "#b42318", warn: "#b54708", info: "#475467" };
  const money = (n: any, c: any) => (n === null || n === undefined ? "-" : (c ? c + " " : "") + Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  let html = '<h2 style="font-family:Arial,sans-serif;margin:0 0 4px">Xero bill exceptions</h2>' +
    '<p style="font-family:Arial,sans-serif;font-size:13px;color:#475467;margin:0 0 12px">' + esc(f.billsChecked) + " bills checked across " + esc(f.orgCount) + " Xero organisations. Read-only: nothing was changed in Xero.</p>";
  if (f.orgWarning) html += '<p style="font-family:Arial,sans-serif;font-size:13px;color:#b42318"><b>' + esc(f.orgWarning) + "</b></p>";
  if (f.errors.length) {
    html += '<h3 style="font-family:Arial,sans-serif;margin:12px 0 6px">Checks that failed</h3><table ' + tbl + "><tr><th " + th + ">Company</th><th " + th + ">Query</th><th " + th + ">Problem</th></tr>";
    for (const e of f.errors) html += "<tr><td " + td + ">" + esc(e.tenant) + "</td><td " + td + ">" + esc(e.query) + "</td><td " + td + ">" + esc(e.message) + "</td></tr>";
    html += "</table>";
  }
  const byCo: Record<string, any[]> = {};
  for (const e of f.exceptions) (byCo[e.company] = byCo[e.company] || []).push(e);
  for (const co of Object.keys(byCo)) {
    html += '<h3 style="font-family:Arial,sans-serif;margin:12px 0 6px">' + esc(co) + " (" + byCo[co].length + ")</h3>" +
      "<table " + tbl + "><tr><th " + th + ">Supplier</th><th " + th + ">Bill</th><th " + th + ">Date</th><th " + th + ">Due</th><th " + th + ">Status</th><th " + th + ">Total</th><th " + th + ">Issues</th><th " + th + ">Open</th></tr>";
    for (const e of byCo[co]) {
      const issues = e.flags.map((x: any) => '<span style="color:' + (colour[x.severity] || "#344054") + '"><b>' + esc(x.code) + "</b>: " + esc(x.message) + "</span>").join("<br>");
      html += "<tr><td " + td + ">" + esc(e.supplier) + "</td><td " + td + ">" + esc(e.number || "-") + "</td><td " + td + ">" + esc(e.date) + "</td><td " + td + ">" + esc(e.due) + "</td><td " + td + ">" + esc(e.status) + "</td><td " + td + ' align="right">' + esc(money(e.total, e.currency)) + "</td><td " + td + ">" + issues + "</td><td " + td + '><a href="' + esc(e.link) + '">Xero</a></td></tr>';
    }
    html += "</table>";
  }
  const n = f.exceptions.length;
  const companies = Object.keys(byCo).length;
  const subject = "[Xero watcher] " + n + " bill exception" + (n === 1 ? "" : "s") + (companies ? " in " + companies + " compan" + (companies === 1 ? "y" : "ies") : "") + (f.errors.length ? ", " + f.errors.length + " check(s) failed" : "");
  return { subject, html };
}


// The n8n "Remember this run" step: only after the digest was sent (or nothing needed sending).
export function remember(state: State, f: ReturnType<typeof checkBills>, startedAt: string, now: number): State {
  const next: State = { lastRunByTenant: { ...state.lastRunByTenant }, reported: { ...state.reported, ...f.reportedUpdates }, billIndex: { ...state.billIndex, ...f.indexUpdates } };
  for (const t of f.changedOk) next.lastRunByTenant[t] = startedAt;
  for (const k of Object.keys(next.reported)) if (now - next.reported[k] > 30 * DAY) delete next.reported[k];
  for (const k of Object.keys(next.billIndex)) if (now - next.billIndex[k].ts > 120 * DAY) delete next.billIndex[k];
  const keys = Object.keys(next.billIndex);
  if (keys.length > 3000) keys.sort((a, b) => next.billIndex[a].ts - next.billIndex[b].ts).slice(0, keys.length - 3000).forEach((k) => delete next.billIndex[k]);
  return next;
}

