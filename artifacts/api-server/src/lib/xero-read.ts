import { COMPANIES } from "../routes/money";
import type { XeroGatewayRequest, XeroGatewayResponse, XeroResource } from "./xero-gateway";
import { xeroGet } from "./xero-direct";

// Direct, read-only Xero reads with the app's own login (8 Dec 2026). The same allowlist
// as the n8n gateway's "Validate request" node (n8n/Hinkley PMS – Xero gateway (read-only).json):
// only these resources and query keys, GETs only, five known companies. Answers in the
// gateway's shape, so every caller works the same whichever way the read went.

const PAGED = ["where", "order", "page", "pageSize"];
type Spec = { path: string; byId?: boolean; idRequired?: boolean; suffix?: string; report?: boolean; query: string[] };
const RESOURCES: Record<XeroResource, Spec> = {
  organisation: { path: "Organisation", query: [] },
  accounts: { path: "Accounts", query: ["where", "order"] },
  trackingCategories: { path: "TrackingCategories", query: ["where", "order", "includeArchived"] },
  contacts: { path: "Contacts", byId: true, query: [...PAGED, "IDs", "includeArchived", "summaryOnly", "searchTerm"] },
  invoices: { path: "Invoices", byId: true, query: [...PAGED, "IDs", "InvoiceNumbers", "ContactIDs", "Statuses", "summaryOnly", "searchTerm"] },
  onlineInvoice: { path: "Invoices", byId: true, idRequired: true, suffix: "/OnlineInvoice", query: [] },
  invoiceHistory: { path: "Invoices", byId: true, idRequired: true, suffix: "/History", query: [] },
  invoiceReminderSettings: { path: "InvoiceReminders/Settings", query: [] },
  creditNotes: { path: "CreditNotes", byId: true, query: PAGED },
  overpayments: { path: "Overpayments", query: PAGED },
  prepayments: { path: "Prepayments", query: PAGED },
  payments: { path: "Payments", byId: true, query: PAGED },
  bankTransactions: { path: "BankTransactions", byId: true, query: PAGED },
  profitAndLoss: { path: "Reports/ProfitAndLoss", report: true, query: ["fromDate", "toDate", "periods", "timeframe", "trackingCategoryID", "standardLayout", "paymentsOnly"] },
  balanceSheet: { path: "Reports/BalanceSheet", report: true, query: ["date", "periods", "timeframe", "trackingOptionID1", "standardLayout", "paymentsOnly"] },
  agedPayables: { path: "Reports/AgedPayablesByContact", report: true, query: ["contactId", "date", "fromDate", "toDate"] },
  bankSummary: { path: "Reports/BankSummary", report: true, query: ["fromDate", "toDate"] },
};
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const reject = (status: number, error: string): XeroGatewayResponse<never> => ({ ok: false, status, error });

export async function xeroDirectRead<T = unknown>(request: XeroGatewayRequest): Promise<XeroGatewayResponse<T>> {
  const tenantId = String(request.tenantId ?? "").toLowerCase();
  const company = COMPANIES.find((item) => item.tenantId === tenantId);
  if (!company) return reject(400, "Unknown tenantId.");
  const spec = RESOURCES[request.resource];
  if (!spec) return reject(400, "Unknown resource.");

  let path = spec.path;
  if (request.id !== undefined && request.id !== null && request.id !== "") {
    if (!spec.byId) return reject(400, `${request.resource} does not take an id.`);
    if (!GUID.test(String(request.id))) return reject(400, "id must be a Xero GUID.");
    path += `/${String(request.id).toLowerCase()}`;
  }
  if (spec.idRequired && path === spec.path) return reject(400, `${request.resource} needs an id.`);
  if (spec.suffix) path += spec.suffix;

  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (!spec.query.includes(key)) return reject(400, `Query parameter "${key}" is not allowed for ${request.resource}.`);
    query[key] = String(value);
  }
  if (query.pageSize !== undefined) {
    const size = Number(query.pageSize);
    if (!Number.isInteger(size) || size < 1 || size > 1000) return reject(400, "pageSize must be a whole number from 1 to 1000.");
  }
  const headers: Record<string, string> = {};
  if (request.ifModifiedSince) headers["If-Modified-Since"] = request.ifModifiedSince.toUTCString();

  const reply = await xeroGet(tenantId, path, query, headers);
  return {
    ok: reply.status < 400, status: reply.status, tenantId, tenantName: company.name, resource: request.resource, retryAfter: reply.retryAfter,
    data: (reply.status === 304 ? null : reply.data) as T,
    ...(reply.status >= 400 ? { error: `Xero said ${reply.status}${typeof reply.data === "object" && reply.data && "Detail" in reply.data ? `: ${String((reply.data as { Detail: unknown }).Detail).slice(0, 200)}` : ""}` } : {}),
  };
}
