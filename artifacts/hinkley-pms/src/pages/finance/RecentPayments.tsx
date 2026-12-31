import { inCurrency } from "@/lib/utils";
import { useState } from "react";
import { ArrowDownLeft, ArrowUpRight } from "lucide-react";
import { getGetRecentInvoicePaymentsQueryKey, useGetRecentInvoicePayments } from "@workspace/api-client-react";
import "./finance.css";

// Overview > Recent invoice payments: money received against sales invoices and paid
// against supplier bills in Xero in the last 14 days, one tab per company.
// From the saved Xero snapshot (every 30 minutes), so opening it costs no Xero reads.
const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const whole = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
const day = (value: string) => new Date(`${value.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const lastDay = (value: string) => new Date(`${value.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const SHOWN = 8;

export const recentPaymentsQueryOptions = { query: { queryKey: getGetRecentInvoicePaymentsQueryKey(), staleTime: 5 * 60_000 } };

export function RecentPayments() {
  const query = useGetRecentInvoicePayments(recentPaymentsQueryOptions);
  const [picked, setPicked] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const data = query.data;
  const companies = data?.companies ?? [];
  const busiest = [...companies].sort((a, b) => b.receivedCount + b.paidCount - (a.receivedCount + a.paidCount))[0];
  const chosen = companies.find((company) => company.tenantId === picked) ?? busiest;
  const rows = chosen ? (all ? chosen.payments : chosen.payments.slice(0, SHOWN)) : [];
  const total = chosen ? chosen.receivedCount + chosen.paidCount : 0;

  return (
    <section className="panel hh-rp" aria-label="Recent invoice payments">
      <div className="panel-head">
        <div>
          <div className="panel-title">Recent invoice payments</div>
          <div className="panel-caption">Paid in and out against invoices in Xero, last {data?.days ?? 14} days{data?.asOf ? ` · as of ${new Date(data.asOf).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : ""}</div>
        </div>
      </div>
      {query.isLoading ? <div className="empty-state">Loading payments…</div>
        : query.isError || !data ? <div className="empty-state">Payments could not be loaded from Xero.</div>
          : !data.ready ? <div className="empty-state">Not read from Xero yet: connect Xero on Accounts (or update the n8n Xero snapshot workflow), then use Refresh from Xero.</div>
            : (
              <>
                <div className="hh-rp-tabs" role="tablist" aria-label="Company">
                  {companies.map((company) => (
                    <button key={company.tenantId} type="button" role="tab" aria-selected={company.tenantId === chosen?.tenantId} className={company.tenantId === chosen?.tenantId ? "active" : ""} onClick={() => { setPicked(company.tenantId); setAll(false); }}>
                      <strong>{company.name.replace(/^Hinkley Homes /, "")}</strong>
                      <span><em className="in">{whole.format(company.received)} in</em> · <em>{whole.format(company.paid)} out</em></span>
                    </button>
                  ))}
                </div>
                {!rows.length ? (
                  <div className="empty-state">
                    <p>No invoice payments in {chosen?.name ?? "this company"} in the last {data.days} days.</p>
                    {chosen?.latest && <p>Last one: <a href={chosen.latest.url} target="_blank" rel="noreferrer noopener" title="Open the invoice in Xero">{[chosen.latest.number, chosen.latest.contact].filter(Boolean).join(", ") || "invoice"}</a>, {money.format(chosen.latest.amount)} {chosen.latest.direction === "in" ? "received" : "paid"} on {lastDay(chosen.latest.date)}.</p>}
                  </div>
                ) : (
                  <div className="table-wrap">
                    <table className="hh-rp-table">
                      <tbody>
                        {rows.map((payment) => (
                          <tr key={payment.id}>
                            <td className="hh-rp-date">{day(payment.date)}</td>
                            <td>
                              <a href={payment.url} target="_blank" rel="noreferrer noopener" title="Open the invoice in Xero">{payment.contact ?? "Unknown contact"}</a>
                              <small>{payment.direction === "in" ? "Received" : "Paid"}{payment.number ? ` · ${payment.number}` : ""}{payment.bankAccount ? ` · ${payment.bankAccount}` : ""}{payment.reconciled ? "" : " · not reconciled"}</small>
                            </td>
                            <td className={`hh-rp-amount ${payment.direction}`}>
                              {payment.direction === "in" ? <ArrowDownLeft size={13} aria-label="Received" /> : <ArrowUpRight size={13} aria-label="Paid" />}
                              {inCurrency(payment.amount, payment.currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {chosen && chosen.payments.length > SHOWN && (
                  <button type="button" className="button hh-rp-more" onClick={() => setAll((value) => !value)}>
                    {all ? "Show fewer" : `Show ${chosen.payments.length - SHOWN} more${total > chosen.payments.length ? ` (latest ${chosen.payments.length} of ${total})` : ""}`}
                  </button>
                )}
              </>
            )}
    </section>
  );
}
