import type { MoneyBankAccount, TellerooBalance } from "@workspace/api-client-react";

// Telleroo is a float Hinkley Homes Ltd tops up and pays suppliers from. Its
// account in Xero should match Telleroo's real balance (saved from Telleroo by
// n8n); a gap means payments or top-ups not yet recorded in Xero. Shared by
// Accounts (month-end checks) and Supplier bills > Pay runs.
export const isTelleroo = (account: MoneyBankAccount) => /telleroo/i.test(account.name);
// Differences under £1 are rounding.
export const TELLEROO_TOLERANCE = 1;
// Xero's balance minus Telleroo's; null when either isn't known.
export const tellerooGap = (account: MoneyBankAccount, real: TellerooBalance | null | undefined) =>
  account.balance === null || !real ? null : Math.round((account.balance - real.available) * 100) / 100;
