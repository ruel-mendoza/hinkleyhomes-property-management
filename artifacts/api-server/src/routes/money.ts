import { Router, type IRouter } from "express";
import { GetMoneyOverviewResponse, GetRevenueTrendResponse } from "@workspace/api-zod";
import { cohoApiKey, readXeroGatewayEnv } from "../lib/integrations-env";
import { cohoGet } from "../lib/coho-api";
import { parseXeroDate, xeroGatewayRequest } from "../lib/xero-gateway";
import { snapshotData } from "../lib/xero-snapshot";
import { feedStart, rentMatchingData, suggestPayments, type BankLine } from "../lib/rent-matching";

// Money section of the Operations overview.
// COHO (Public API v1.1) is the source for tenant money: rent collection,
// arrears (credit control), deposits and rent reviews. Xero, through the n8n
// gateway, is the source for banking: unreconciled transactions per company
// and, once the gateway's "Xero reports" credential is set up, bank balances.
// Both are read-only here, and each source fails on its own.

type RecordValue = Record<string, unknown>;
const asRecord = (value: unknown): RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {};
const list = (value: unknown): RecordValue[] => (Array.isArray(value) ? value.map(asRecord) : []);
const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const amount = (value: unknown): number | null => {
  const parsed = typeof value === "string" ? Number(value.replace(/,/g, "")) : value;
  return num(parsed);
};

const ukDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" });
const toUkDate = (value: unknown): string | null => {
  const text = str(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : ukDate.format(date);
};
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const RENT_REVIEW_DAYS = 28;

// The five Xero organisations. Notes mark companies that don't hold tenant
// rent or deposits, so their banking isn't read as property money.
// moneyHeld is Ed's description (email, 23 Oct 2026): Management and Lettings
// are agencies holding landlords' money in a client account; Hinkley Homes Ltd
// and Stays lease and run their properties, so the income is their own.
// EDJ Investments (shown as Hinkley Homes Holdings before 7 Dec 2026) wasn't covered, so it stays unconfirmed.
// Rows saved before the rename still say Hinkley Homes Holdings; shown with today's name (Ed, 7 Dec 2026).
export const currentCompanyNames = <T extends string | null>(text: T): T =>
  (text === null ? text : text.replace(/Hinkley Homes Holdings(?: Ltd| Limited)?/g, "EDJ Investments")) as T;

export const COMPANIES = [
  { tenantId: "47f65b32-d0d7-4417-bb5c-89ff2d93651e", name: "Hinkley Homes Lettings", holdsPropertyMoney: true, moneyHeld: "client", note: null },
  { tenantId: "3ae8a283-c7e0-4287-9bcd-4c2561295890", name: "EDJ Investments", holdsPropertyMoney: true, moneyHeld: null, note: null },
  { tenantId: "9d1fee42-4203-47d8-87aa-6fa8e8ac0fef", name: "Hinkley Homes Ltd", holdsPropertyMoney: true, moneyHeld: "own", note: null },
  {
    tenantId: "0a290129-b001-4bfb-903d-d27a8ac55738",
    name: "Hinkley Homes Management",
    holdsPropertyMoney: false,
    moneyHeld: "client",
    note: "Does not hold property money: management fees and running costs only.",
  },
  {
    tenantId: "4c807578-e0a7-49ad-9644-8e705aec0c2a",
    name: "Hinkley Homes Stays",
    holdsPropertyMoney: false,
    moneyHeld: "own",
    note: "Does not hold property money: short-stay bookings, not tenant rent or deposits.",
  },
] as const;

// --- COHO --------------------------------------------------------------------------

async function allPages(path: string): Promise<RecordValue[]> {
  const items: RecordValue[] = [];
  for (let page = 1; page <= 20; page++) {
    const payload = asRecord(await cohoGet(`${path}${path.includes("?") ? "&" : "?"}page=${page}&pageSize=100`));
    items.push(...list(payload.items));
    if (payload.hasNextPage !== true) break;
  }
  return items;
}

async function cohoMoney() {
  // COHO answers some paths with 404 when there is no query string; "_=0" is ignored.
  const [collection, arrears, depositSummary, deposits, tenancies, reviews] = await Promise.all([
    cohoGet("/rent-collection/overview?_=0").then(asRecord),
    allPages("/credit-control/tenancies?scope=overdue"),
    cohoGet("/deposits/summary?_=0").then(asRecord),
    allPages("/deposits?category=Active"),
    allPages("/tenancies?includeCurrent=true"),
    allPages("/rent-review/tenancies?dueDays=All"),
  ]);
  const summary = asRecord(collection.rentCollectionSummary);
  const today = ukDate.format(new Date());
  // Unmatched bank lines for the same amount suggest the rent may already be paid.
  // Best effort: arrears still show if the bank feed can't be read.
  let suggestions = new Map<string, BankLine>();
  try {
    const feed = await rentMatchingData(feedStart(today));
    suggestions = suggestPayments(feed.arrears, feed.lines, today);
  } catch {
    // Leave suggestions empty.
  }
  const reviewHorizon = addDays(today, RENT_REVIEW_DAYS);
  const withDeposit = new Set(deposits.map((deposit) => str(deposit.tenancyGuid)));
  const propertyNames = new Map<string, string>();
  for (const item of [...arrears, ...deposits, ...reviews]) {
    const reference = str(item.propertyReference);
    const name = str(item.propertyName) ?? str(item.name);
    if (reference && name) propertyNames.set(reference, name);
  }

  return {
    error: null,
    paidThisMonth: num(summary.amountPaidThisMonth) ?? 0,
    dueThisMonth: num(summary.amountDueThisMonth) ?? 0,
    dueNextMonth: num(summary.amountDueNextMonth) ?? 0,
    dueToday: num(summary.amountDueToday) ?? 0,
    overdue: num(summary.amountOverdue) ?? 0,
    arrears: arrears
      .filter((item) => item.exclude !== true && (num(item.totalOutstanding) ?? 0) > 0)
      .map((item) => ({
        propertyReference: str(item.propertyReference) ?? "",
        propertyName: str(item.propertyName) ?? "Unknown property",
        tenantName: str(item.tenantName),
        outstanding: num(item.totalOutstanding) ?? 0,
        daysInArrears: Math.max(Math.trunc(num(item.daysInArrears) ?? 0), 0),
        earliestDue: toUkDate(item.earliestDateDue),
        possiblePayment: (() => {
          const line = suggestions.get(String(item.tenancyGuid));
          return line ? { date: line.date, amount: line.amount, payer: line.payer, reference: line.reference ?? line.description } : null;
        })(),
      }))
      .sort((a, b) => b.daysInArrears - a.daysInArrears || b.outstanding - a.outstanding),
    depositsHeld: num(depositSummary.active) ?? 0,
    depositsHeldTotal: num(depositSummary.activeTotal) ?? 0,
    depositsPending: num(depositSummary.pending) ?? 0,
    depositsClosing: num(depositSummary.closing) ?? 0,
    depositsClosingOverdue: num(depositSummary.closingOverdue) ?? 0,
    tenanciesWithoutDeposit: tenancies
      .filter((tenancy) => tenancy.status === "active" && !withDeposit.has(str(tenancy.guid)))
      .map((tenancy) => {
        const reference = str(tenancy.propertyReference) ?? "";
        return { propertyReference: reference, propertyName: propertyNames.get(reference) ?? reference };
      }),
    rentReviews: reviews
      .map((review) => ({ review, next: toUkDate(review.nextRentReview) }))
      .filter((entry): entry is { review: RecordValue; next: string } => Boolean(entry.next && entry.next <= reviewHorizon))
      .map(({ review, next }) => ({
        propertyReference: str(review.propertyReference) ?? "",
        propertyName: str(review.name) ?? "Unknown property",
        currentRent: num(review.currentRent),
        paymentFrequency: str(review.paymentFrequency),
        nextReview: next,
        overdue: next < today,
      }))
      .sort((a, b) => a.nextReview.localeCompare(b.nextReview)),
  };
}

// --- Xero ----------------------------------------------------------------------------

// Bank Summary rows: one per bank account with opening balance, cash received,
// cash spent and closing balance. Columns are found by their header text.
export function parseBankSummary(data: unknown) {
  const rows = list(asRecord(list(asRecord(data).Reports)[0]).Rows);
  const header = list(rows.find((row) => row.RowType === "Header")?.Cells).map((cell) => String(cell.Value ?? "").toLowerCase());
  const column = (word: string) => header.findIndex((label) => label.includes(word));
  const [received, spent, closing] = [column("received"), column("spent"), column("closing")];
  return rows
    .filter((row) => row.RowType === "Section")
    .flatMap((section) => list(section.Rows))
    .filter((row) => row.RowType === "Row")
    .map((row) => {
      const cells = list(row.Cells);
      const value = (index: number) => (index >= 0 ? amount(cells[index]?.Value) : null);
      const accountId = str(list(cells[0]?.Attributes).find((attribute) => attribute.Id === "accountID")?.Value);
      return { accountId, name: str(cells[0]?.Value) ?? "Bank account", balance: value(closing), moneyIn: value(received), moneyOut: value(spent) };
    });
}

// Xero marks payment platforms (Stripe, PayPal…) as ordinary BANK accounts, so
// they are told apart by name; cards come from Xero's BankAccountType.
// Telleroo is not one of them: "Telleroo - HINKLEY HOMES LTD" is a real account
// that Hinkley Homes Ltd tops up and pays suppliers from, so it holds a balance
// and counts as a bank account.
type AccountKind = "bank" | "card" | "payments";
const PAYMENT_PLATFORM = /stripe|paypal|gocardless|square|sumup|worldpay/i;
const accountKind = (name: string, bankAccountType: string | null): AccountKind =>
  bankAccountType === "CREDITCARD" ? "card" : PAYMENT_PLATFORM.test(name) ? "payments" : "bank";
// A payment platform should pay out to the bank regularly; above this it is worth a look.
const PAYMENTS_BALANCE_ALERT = 10_000;
const gbp = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const joinNames = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "");

function bankingNotices(name: string, accounts: { name: string; kind: AccountKind; balance: number | null }[], bankTotal: number | null): string[] {
  const notices: string[] = [];
  // Cards and platforms sitting at £0 don't distort anything, so they aren't mentioned.
  const nonZero = (kind: AccountKind) => accounts.filter((account) => account.kind === kind && (account.balance ?? 0) !== 0);
  const cards = nonZero("card");
  const platforms = nonZero("payments");
  if (cards.length || platforms.length) {
    const parts = [
      cards.length ? `${cards.length === 1 ? "a credit card" : `${cards.length} credit cards`} (${joinNames(cards.map((account) => account.name))})` : "",
      platforms.length ? `${platforms.length === 1 ? "a payment platform account" : "payment platform accounts"} (${joinNames(platforms.map((account) => account.name))})` : "",
    ].filter(Boolean);
    notices.push(
      `Xero's bank summary for ${name} mixes real bank accounts with ${parts.join(" and ")}. ` +
        `The bank total here (${bankTotal === null ? "—" : gbp.format(bankTotal)}) counts real bank accounts only; cards and payment platforms are listed separately.`,
    );
  }
  for (const account of platforms) {
    if (account.balance !== null && Math.abs(account.balance) >= PAYMENTS_BALANCE_ALERT) {
      notices.push(`${account.name} (${name}) shows ${gbp.format(account.balance)}. A payment platform balance this high usually means payouts aren't being matched to the bank in Xero. Please check.`);
    }
  }
  return notices;
}

// Every page of a Xero list (100 a page; an error rather than a part total past 5,000 records) through the n8n gateway.
async function readAllPages(tenantId: string, resource: "bankTransactions" | "payments", where: string, key: string): Promise<RecordValue[]> {
  const items: RecordValue[] = [];
  for (let page = 1; page <= 50; page++) {
    const response = await xeroGatewayRequest({ tenantId, resource, query: { where, page, pageSize: 100 } });
    if (!response.ok) throw new Error(response.status === 429 ? "Xero is rate limiting; try again shortly." : `Xero returned HTTP ${response.status}.`);
    const batch = list(asRecord(response.data)[key]);
    items.push(...batch);
    if (batch.length < 100) break;
    if (page === 50) throw new Error("Xero has more than 5,000 records here, too many to total reliably.");
  }
  return items;
}

// Payment types where money comes in: customer payments, and supplier refunds of credit notes, overpayments and prepayments.
const PAYMENT_IN = new Set(["ACCRECPAYMENT", "APCREDITPAYMENT", "APOVERPAYMENTPAYMENT", "APPREPAYMENTPAYMENT"]);
// amount is 0 for an entry in another currency: it counts as unmatched, but isn't added up as pounds.
type UnmatchedEntry = { moneyIn: boolean; amount: number; day: string | null; accountId: string | null };
const dayOf = (value: unknown) => parseXeroDate(value)?.toISOString().slice(0, 10) ?? null;

// Xero entries not yet matched to a bank line. A batch payment is one bank line, so its
// payments count once. Payments to accounts that aren't bank accounts can never be
// reconciled, so they're skipped (unless the bank account list couldn't be read).
const inPounds = (record: RecordValue) => (str(record.CurrencyCode) ?? "GBP") === "GBP";
function unmatchedEntries(transactions: RecordValue[], payments: RecordValue[], bankAccounts: Map<string | null, string | null>): UnmatchedEntry[] {
  const entries: UnmatchedEntry[] = transactions.map((transaction) => ({
    moneyIn: String(transaction.Type).startsWith("RECEIVE"),
    amount: inPounds(transaction) ? num(transaction.Total) ?? 0 : 0,
    day: dayOf(transaction.Date),
    accountId: str(asRecord(transaction.BankAccount).AccountID),
  }));
  const batches = new Map<string, UnmatchedEntry>();
  for (const payment of payments) {
    const accountId = str(asRecord(payment.Account).AccountID);
    if (bankAccounts.size && !bankAccounts.has(accountId)) continue;
    const moneyIn = PAYMENT_IN.has(String(payment.PaymentType));
    const entry = { moneyIn, amount: inPounds(asRecord(payment.Invoice)) ? Math.abs(num(payment.Amount) ?? 0) : 0, day: dayOf(payment.Date), accountId };
    const batchId = str(payment.BatchPaymentID) ?? str(asRecord(payment.BatchPayment).BatchPaymentID);
    if (!batchId) { entries.push(entry); continue; }
    const batch = batches.get(batchId);
    if (batch) batch.amount += entry.amount;
    else batches.set(batchId, entry);
  }
  return [...entries, ...batches.values()];
}

async function companyBanking(company: (typeof COMPANIES)[number]) {
  const base = {
    tenantId: company.tenantId,
    name: company.name,
    holdsPropertyMoney: company.holdsPropertyMoney,
    moneyHeld: company.moneyHeld as "client" | "own" | null,
    note: company.note,
    error: null as string | null,
    unreconciledCount: 0,
    unreconciledBeforeMonth: 0,
    unreconciledIn: 0,
    unreconciledOut: 0,
    oldestUnreconciled: null as string | null,
    bankAccounts: [] as {
      name: string; kind: AccountKind; balance: number | null; moneyIn: number | null; moneyOut: number | null;
      unreconciledCount: number; oldestUnreconciled: string | null;
    }[],
    balancesError: null as string | null,
    bankTotal: null as number | null,
    notices: [] as string[],
  };
  const today = ukDate.format(new Date());
  const monthStart = `${today.slice(0, 8)}01`;
  // The saved Xero snapshot (lib/xero-snapshot.ts) where it has the data; a live
  // gateway read only for what it doesn't (or a bank summary from last month).
  const [txSaved, paymentsSaved, summarySaved, accountsSaved] = await Promise.all([
    snapshotData(company.tenantId, "bank_transactions"), snapshotData(company.tenantId, "payments"),
    snapshotData(company.tenantId, "bank_summary"), snapshotData(company.tenantId, "bank_accounts"),
  ]);
  const summaryFits = !!summarySaved && summarySaved.params.fromDate === monthStart;
  if (!txSaved || !paymentsSaved || !summaryFits || !accountsSaved) bankingLive.add(company.tenantId);
  const [entries, summary, accounts] = await Promise.all([
    // Spend/receive money and transfers come from BankTransactions; invoice and
    // bill payments are only on Payments, so both are read.
    Promise.all([
      txSaved ? Promise.resolve(list(txSaved.data)) : readAllPages(company.tenantId, "bankTransactions", 'IsReconciled==false&&Status=="AUTHORISED"', "BankTransactions"),
      // If Payments can't be read, the count falls back to BankTransactions alone, with a note.
      (paymentsSaved ? Promise.resolve(list(paymentsSaved.data)) : readAllPages(company.tenantId, "payments", 'IsReconciled==false&&Status=="AUTHORISED"', "Payments")).catch((error: unknown) => error as Error),
    ]).catch((error: unknown) => error as Error),
    (summaryFits
      ? Promise.resolve({ ok: true, status: 200, data: summarySaved!.data } as Awaited<ReturnType<typeof xeroGatewayRequest>>)
      : xeroGatewayRequest({ tenantId: company.tenantId, resource: "bankSummary", query: { fromDate: monthStart, toDate: today } })
    ).catch((error: unknown) => error as Error),
    // Only needed to spot credit cards; without it every account counts as a bank account.
    (accountsSaved ? Promise.resolve({ data: { Accounts: list(accountsSaved.data) } as unknown }) : xeroGatewayRequest({ tenantId: company.tenantId, resource: "accounts", query: { where: 'Type=="BANK"' } }))
      .then((response) => new Map(list(asRecord(response.data).Accounts).map((account) => [str(account.AccountID), str(account.BankAccountType)])))
      .catch(() => new Map<string | null, string | null>()),
  ]);

  // Unmatched entries per bank account (Xero AccountID), for the clearing-account view.
  const perAccount = new Map<string, { count: number; oldest: string | null }>();
  if (entries instanceof Error) {
    base.error = entries.message;
  } else {
    const [transactions, payments] = entries;
    for (const entry of unmatchedEntries(transactions, payments instanceof Error ? [] : payments, accounts)) {
      if (entry.moneyIn) base.unreconciledIn += entry.amount;
      else base.unreconciledOut += entry.amount;
      const { day } = entry;
      if (day && (!base.oldestUnreconciled || day < base.oldestUnreconciled)) base.oldestUnreconciled = day;
      if (day && day < monthStart) base.unreconciledBeforeMonth += 1;
      base.unreconciledCount += 1;
      if (entry.accountId) {
        const account = perAccount.get(entry.accountId) ?? { count: 0, oldest: null };
        account.count += 1;
        if (day && (!account.oldest || day < account.oldest)) account.oldest = day;
        perAccount.set(entry.accountId, account);
      }
    }
    base.unreconciledIn = Math.round(base.unreconciledIn * 100) / 100;
    base.unreconciledOut = Math.round(base.unreconciledOut * 100) / 100;
  }

  if (summary instanceof Error) {
    base.balancesError = summary.message;
  } else if (!summary.ok) {
    base.balancesError =
      summary.status === 400
        ? "Import the updated n8n Xero gateway to show bank balances."
        : [401, 403, 502].includes(summary.status)
          ? "Bank balances need Xero's reports permission on the n8n \"Xero reports\" credential."
          : `Xero returned HTTP ${summary.status} for the bank summary.`;
  } else {
    base.bankAccounts = parseBankSummary(summary.data).map(({ accountId, ...account }) => ({
      ...account,
      kind: accountKind(account.name, accounts.get(accountId) ?? null),
      unreconciledCount: (accountId && perAccount.get(accountId)?.count) || 0,
      oldestUnreconciled: (accountId && perAccount.get(accountId)?.oldest) || null,
    }));
    const bankBalances = base.bankAccounts.filter((account) => account.kind === "bank" && account.balance !== null);
    base.bankTotal = Math.round(bankBalances.reduce((sum, account) => sum + (account.balance ?? 0), 0) * 100) / 100;
    base.notices = bankingNotices(company.name, base.bankAccounts, base.bankTotal);
  }
  if (!(entries instanceof Error) && entries[1] instanceof Error) {
    base.notices.push(`Invoice and bill payments in ${company.name} couldn't be read from Xero (${entries[1].message}), so its unmatched count only includes spend and receive money.`);
  }
  return base;
}

// --- Revenue trend (Xero profit and loss) --------------------------------------------

const TREND_MONTHS = 6;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const round2 = (value: number) => Math.round(value * 100) / 100;

// What to ask Xero for the profit and loss of `count` months ending with `last` (YYYY-MM). Xero cuts
// every month at the last one's day (30 June makes May end on the 30th), so when the last month is
// short the next one, which always has 31 days, is asked for too; parseProfitAndLoss drops it.
export function trendQuery(last: string, count: number): Record<string, string> {
  const [year, month] = last.split("-").map(Number);
  const extra = new Date(Date.UTC(year, month, 0)).getUTCDate() < 31 ? 1 : 0;
  return {
    fromDate: new Date(Date.UTC(year, month - 1 + extra, 1)).toISOString().slice(0, 10),
    toDate: new Date(Date.UTC(year, month + extra, 0)).toISOString().slice(0, 10),
    periods: String(count - 1 + extra), timeframe: "MONTH",
  };
}

// The last TREND_MONTHS months as YYYY-MM, oldest first, ending with this UK month.
function trendMonths(): string[] {
  const [year, month] = ukDate.format(new Date()).split("-").map(Number);
  return Array.from({ length: TREND_MONTHS }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1 - (TREND_MONTHS - 1 - index), 1));
    return date.toISOString().slice(0, 7);
  });
}

// Xero's monthly P&L has one column per month, newest first, headed like
// "31 Oct 26". Revenue is every "Total … Income" summary row (trading and other
// income); net profit is the "Net Profit" row, and expenses are the difference,
// so cost of sales, operating and other expenses are all included.
export function parseProfitAndLoss(data: unknown, months: string[]) {
  const rows = list(asRecord(list(asRecord(data).Reports)[0]).Rows);
  const header = list(rows.find((row) => row.RowType === "Header")?.Cells).slice(1).map((cell) => String(cell.Value ?? ""));
  const columnMonth = header.map((label, index) => {
    const match = label.toLowerCase().match(/([a-z]{3})[a-z]*\s+(\d{2,4})\s*$/);
    const monthIndex = match ? MONTHS.indexOf(match[1]) : -1;
    if (!match || monthIndex < 0) return months[header.length - 1 - index] ?? null; // newest first; a month past the last is left out
    const year = match[2].length === 2 ? 2000 + Number(match[2]) : Number(match[2]);
    return `${year}-${String(monthIndex + 1).padStart(2, "0")}`;
  });
  const revenue = new Map<string, number>();
  const expenses = new Map<string, number>();
  const net = new Map<string, number>();
  const add = (map: Map<string, number>, cells: RecordValue[]) =>
    cells.slice(1).forEach((cell, index) => {
      const month = columnMonth[index];
      if (month) map.set(month, (map.get(month) ?? 0) + (amount(cell.Value) ?? 0));
    });
  const walk = (items: RecordValue[]) => {
    for (const row of items) {
      if (row.RowType === "Section") walk(list(row.Rows));
      if (row.RowType !== "Row" && row.RowType !== "SummaryRow") continue;
      const cells = list(row.Cells);
      const label = String(cells[0]?.Value ?? "").trim();
      if (/^net (profit|loss)/i.test(label)) add(net, cells);
      else if (row.RowType === "SummaryRow" && /^total\b.*\b(income|turnover|revenue)$/i.test(label)) add(revenue, cells);
      else if (row.RowType === "SummaryRow" && /^total\b.*\b(expenses|cost of sales)$/i.test(label)) add(expenses, cells);
    }
  };
  walk(rows);
  return months.map((month) => {
    const income = revenue.get(month) ?? 0;
    const netProfit = net.has(month) ? net.get(month)! : income - (expenses.get(month) ?? 0);
    return { month, revenue: round2(income), expenses: round2(income - netProfit), netProfit: round2(netProfit) };
  });
}

async function companyTrend(company: (typeof COMPANIES)[number], months: string[]) {
  const base = { tenantId: company.tenantId, name: company.name, error: null as string | null, months: [] as ReturnType<typeof parseProfitAndLoss> };
  const last = months[months.length - 1];
  const query = trendQuery(last, months.length);
  try {
    // The saved snapshot when it covers the same months; otherwise a live read.
    const saved = await snapshotData(company.tenantId, "profit_and_loss");
    const fits = !!saved && saved.params.fromDate === query.fromDate && saved.params.toDate === query.toDate && Number(saved.params.periods) === Number(query.periods);
    const response = fits
      ? ({ ok: true, status: 200, data: saved!.data } as Awaited<ReturnType<typeof xeroGatewayRequest>>)
      : await xeroGatewayRequest({
        tenantId: company.tenantId,
        resource: "profitAndLoss",
        query,
      });
    if (!response.ok) {
      base.error =
        response.status === 429
          ? "Xero is rate limiting; try again shortly."
          : [401, 403, 502].includes(response.status)
            ? "Profit and loss needs Xero's reports permission on the n8n \"Xero reports\" credential."
            : `Xero returned HTTP ${response.status} for the profit and loss report.`;
      return base;
    }
    base.months = parseProfitAndLoss(response.data, months);
  } catch (error) {
    base.error = (error as Error).message;
  }
  return base;
}

// --- Route ---------------------------------------------------------------------------

// Says which secret is missing or wrong (names only, never values), so a
// deployment without the gateway secrets is easy to fix.
function gatewaySetupError(gateway: ReturnType<typeof readXeroGatewayEnv>): string {
  if (gateway.status === "invalid") return `The n8n Xero gateway settings need fixing: ${gateway.problems.join("; ")}.`;
  return "The n8n Xero gateway is not configured: add the N8N_XERO_GATEWAY_URL and N8N_XERO_GATEWAY_KEY secrets to this deployment and redeploy.";
}

const CACHE_MS = 5 * 60_000;
let cache: { at: number; body: unknown } | null = null;
// Each Xero read through n8n counts towards n8n's monthly execution limit (about
// 20 reads for the five companies), so the banking figures are kept 30 minutes
// while COHO's rent figures are refreshed every 5. A failed read is retried
// after 15 minutes rather than on every page load (each retry is several gateway
// executions, and a company Xero is rate-limiting would only be refused again).
const XERO_CACHE_MS = 30 * 60_000;
const XERO_RETRY_MS = 15 * 60_000;
const SAVED_CACHE_MS = 60_000;
// Companies whose banking was read live (not from the snapshot) in the current load.
const bankingLive = new Set<string>();
type XeroBanking = { error: string | null; companies: Awaited<ReturnType<typeof companyBanking>>[] };
let xeroCache: { at: number; ttl: number; body: XeroBanking } | null = null;
// Requests that arrive while a read is running share it, rather than each starting ~20 gateway calls.
let xeroLoading: Promise<XeroBanking> | null = null;
async function xeroBanking(refresh: boolean): Promise<XeroBanking> {
  if (!refresh && xeroCache && Date.now() - xeroCache.at < xeroCache.ttl) return xeroCache.body;
  if (xeroLoading) return xeroLoading;
  bankingLive.clear();
  xeroLoading = Promise.all(COMPANIES.map(companyBanking))
    .then((companies) => {
      const body = { error: null, companies };
      // From the saved snapshot it costs nothing to re-read, so keep it only a minute.
      const ttl = companies.some((company) => company.error) ? XERO_RETRY_MS : bankingLive.size ? XERO_CACHE_MS : SAVED_CACHE_MS;
      xeroCache = { at: Date.now(), ttl, body };
      return body;
    })
    .finally(() => { xeroLoading = null; });
  return xeroLoading;
}

const moneyRouter: IRouter = Router();

moneyRouter.get("/overview/money", async (req, res): Promise<void> => {
  if (cache && Date.now() - cache.at < CACHE_MS && req.query.refresh !== "1") {
    res.json(cache.body);
    return;
  }
  const emptyCoho = {
    paidThisMonth: 0, dueThisMonth: 0, dueNextMonth: 0, dueToday: 0, overdue: 0, arrears: [],
    depositsHeld: 0, depositsHeldTotal: 0, depositsPending: 0, depositsClosing: 0, depositsClosingOverdue: 0,
    tenanciesWithoutDeposit: [], rentReviews: [],
  };
  const gateway = readXeroGatewayEnv();
  const [coho, xero] = await Promise.all([
    cohoApiKey()
      ? cohoMoney().catch((error: unknown) => {
          req.log.warn({ err: error }, "COHO money overview unavailable");
          return { ...emptyCoho, error: "COHO could not be reached." };
        })
      : Promise.resolve({ ...emptyCoho, error: "COHO_API_KEY is not configured." }),
    gateway.status === "configured"
      ? xeroBanking(req.query.refresh === "1")
      : Promise.resolve({ error: gatewaySetupError(gateway), companies: [] as Awaited<ReturnType<typeof companyBanking>>[] }),
  ]);
  const body = GetMoneyOverviewResponse.parse({ asOf: new Date().toISOString(), coho, xero });
  // Only cache complete answers, so a COHO or Xero blip is retried on the next load.
  const failed = coho.error || xero.error || xero.companies.some((company) => company.error);
  cache = failed ? null : { at: Date.now(), body };
  res.json(body);
});

// P&L moves slowly and costs one Xero report call per company, so it is kept longer.
const TREND_CACHE_MS = 30 * 60_000;
let trendCache: { at: number; body: unknown } | null = null;
let trendLoading: Promise<unknown> | null = null;

moneyRouter.get("/overview/revenue-trend", async (req, res): Promise<void> => {
  if (trendCache && Date.now() - trendCache.at < TREND_CACHE_MS && req.query.refresh !== "1") {
    res.json(trendCache.body);
    return;
  }
  // Shared while running, and a failed read is kept 2 minutes, so page loads don't each start 5+ gateway calls.
  trendLoading ??= (async () => {
    const months = trendMonths();
    const gateway = readXeroGatewayEnv();
    const companies = gateway.status === "configured" ? await Promise.all(COMPANIES.map((company) => companyTrend(company, months))) : [];
    const error = gateway.status === "configured" ? null : gatewaySetupError(gateway);
    const body = GetRevenueTrendResponse.parse({ asOf: new Date().toISOString(), months, error, companies });
    const failed = Boolean(error || companies.some((company) => company.error));
    trendCache = { at: failed ? Date.now() - TREND_CACHE_MS + XERO_RETRY_MS : Date.now(), body };
    return body;
  })().finally(() => { trendLoading = null; });
  res.json(await trendLoading);
});

export default moneyRouter;
