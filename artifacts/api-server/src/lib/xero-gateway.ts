import { readXeroGatewayEnv } from "./integrations-env";
import { logger } from "./logger";
import { XeroDirectError, xeroLoginTenants } from "./xero-direct";
import { xeroDirectRead } from "./xero-read";

// Read-only Xero access. Since 8 Dec 2026 the app reads Xero directly with its own login
// (lib/xero-direct.ts, lib/xero-read.ts) for every company that login covers, so reads
// cost no n8n executions; otherwise it goes through the n8n gateway workflow, as before.
// The resources and query keys here mirror the allowlist in the n8n gateway workflow and
// lib/xero-read.ts; both re-validate every request.
export type XeroResource =
  | "organisation"
  | "accounts"
  | "trackingCategories"
  | "contacts"
  | "invoices"
  | "onlineInvoice"
  | "invoiceHistory"
  | "invoiceReminderSettings"
  | "creditNotes"
  // Only the app's own login reads these two (the Xero snapshot); the n8n gateway doesn't know them.
  | "overpayments"
  | "prepayments"
  | "payments"
  | "bankTransactions"
  | "profitAndLoss"
  | "balanceSheet"
  | "agedPayables"
  | "bankSummary";

export type XeroGatewayRequest = {
  tenantId: string;
  resource: XeroResource;
  // Xero GUID for a single record (contacts, invoices, onlineInvoice, creditNotes, payments, bankTransactions).
  id?: string;
  query?: Record<string, string | number | boolean>;
  // Only records changed since this time (sent to Xero as If-Modified-Since).
  ifModifiedSince?: Date;
};

export type XeroGatewayResponse<T = unknown> = {
  ok: boolean;
  // Xero's HTTP status (or the gateway's 400 for a rejected request).
  status: number;
  tenantId?: string;
  tenantName?: string;
  resource?: XeroResource;
  // Seconds to wait when Xero rate-limits (status 429).
  retryAfter?: string | null;
  error?: string;
  data?: T;
};

export class XeroGatewayError extends Error {}

// Xero's JSON dates look like "/Date(1696118400000+0000)/"; the *String
// variants (e.g. DueDateString) are ISO without a timezone. Both mean UTC.
export function parseXeroDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const msDate = value.match(/\/Date\((-?\d+)(?:[+-]\d{4})?\)\//);
  const date = msDate ? new Date(Number(msDate[1])) : new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

const TIMEOUT_MS = 45_000;

export async function xeroGatewayRequest<T = unknown>(
  request: XeroGatewayRequest,
): Promise<XeroGatewayResponse<T>> {
  const direct = await xeroLoginTenants().catch(() => null);
  if (direct?.has(String(request.tenantId).toLowerCase())) {
    try {
      return await xeroDirectRead<T>(request);
    } catch (error) {
      // The app's login failed (e.g. revoked in Xero): use n8n if it's set up, else report it.
      logger.warn({ err: error, resource: request.resource }, "Direct Xero read failed; trying the n8n gateway");
      if (readXeroGatewayEnv().status !== "configured") throw new XeroGatewayError(error instanceof XeroDirectError ? error.message : `Xero couldn't be read: ${(error as Error).message}`);
    }
  }
  return viaN8n<T>(request);
}

async function viaN8n<T>(request: XeroGatewayRequest): Promise<XeroGatewayResponse<T>> {
  const env = readXeroGatewayEnv();
  if (env.status !== "configured") {
    throw new XeroGatewayError(
      env.status === "invalid" ? env.problems.join("; ") : "The n8n Xero gateway is not configured.",
    );
  }

  let response: Response;
  try {
    response = await fetch(env.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Hinkley-Gateway-Key": env.key,
      },
      body: JSON.stringify({
        ...request,
        ifModifiedSince: request.ifModifiedSince?.toISOString(),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new XeroGatewayError(`Could not reach the n8n Xero gateway: ${(error as Error).message}`);
  }

  const text = await response.text();
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = undefined;
  }
  // n8n answers with its own non-JSON or {message} body when the key is wrong,
  // the workflow is inactive, or the workflow itself fails.
  if (!payload || typeof payload !== "object" || !("status" in payload)) {
    throw new XeroGatewayError(
      response.status === 403 || response.status === 401
        ? "The n8n gateway rejected the key (check N8N_XERO_GATEWAY_KEY)."
        : response.status === 404
          ? "The n8n gateway workflow was not found or is not active."
          : `The n8n gateway returned an unexpected HTTP ${response.status} response.`,
    );
  }
  return payload as XeroGatewayResponse<T>;
}
