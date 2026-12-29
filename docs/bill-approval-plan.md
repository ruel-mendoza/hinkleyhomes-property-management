# Plan: approve supplier bills in the app, then update Xero

**Status (2 Dec 2026):** Phases 1–3 built (test mode by default); Phase 4 (testing, then live) to do. Ruel decided not to ask Ed; the choices below are ours.

**Built differently from the plan:**
- Approvers come from the `BILL_APPROVERS` secret, not an in-app list, so only people with access to the app's secrets can change who approves. Mode and amount limit are in the app (mode: approvers; limit: only the emails in `APPROVAL_LIMIT_EDITORS`; audit-logged).
- n8n replies with the results in the same call (like payment reminders), so there's no `/integrations/bill-approvals/result` endpoint and no separate Send button: Approve sends straight away, one n8n execution per click.
- Bills come from the cached To pay read (drafts included), so the list costs no extra n8n execution.
- The daily retry (step 10) isn't built: a failed approval stays on the bill with the reason, and approving again is safe because n8n re-reads the bill first.
- Account codes aren't checked in the app; Xero's own validation message is shown if it refuses.

**What it does:** staff approve a draft bill on a new **Supplier bills › To approve** tab. The app saves the approval and asks n8n to set the bill to Approved in that company's Xero. It also tags the invoice email Red in accounts@. The bill then shows in New pay run without anyone tagging it by hand.

## Choices

| Decision | Default |
|---|---|
| Who can approve | A named list of staff emails, kept in app settings. Empty means nobody can. Changes are audit-logged. |
| Amount limit | An optional setting: bills above £X can only be approved in Xero. It starts off. |
| Mode | **Test mode first.** It records "would approve" and changes nothing in Xero or Outlook. Then live. |
| Red tag | Approving in the app tags the email Red. Michelle's manual Red tag still works as it does now. |
| How Xero is written | The app calls an n8n webhook, the same way payment reminders work (`N8N_REMINDER_WEBHOOK_URL`). n8n holds the Xero login. Approvals are sent in **batches**, one n8n run per click, not one per bill. |

## How it fits together

```
To approve tab ──Approve──▶ API: checks + save "queued" + audit log
                                   │  (Send to Xero, batched)
                                   ▼
                     n8n "Approve bills" webhook
                       re-reads each bill → still DRAFT/SUBMITTED, same total?
                       → POST Invoices Status=AUTHORISED (per company)
                                   │
                                   ▼
               POST /api/integrations/bill-approvals/result
                 → approved / failed + reason
                 → tag accounts@ email Red, refresh To pay cache
```

## Phase 1: the data and the checks (no Xero changes yet)

1. **API contract** (`openapi.yaml` → codegen):
   - `GET /bill-approvals`: bills awaiting approval, with their checks.
   - `POST /bill-approvals`: approve a list of bills.
   - `POST /bill-approvals/send`: send queued approvals to Xero.
   - `GET`/`PUT /bill-approvals/settings`: approvers, amount limit, mode.
   - `POST /integrations/bill-approvals/result`: n8n reports back, protected by the sync key.
2. **Database** (`lib/db/src/schema/finance.ts`):
   - `bill_approvals` table with:
     - Xero company and bill id
     - bill number, supplier, total
     - Xero's `UpdatedDateUTC` at the time of approval
     - who approved it and when
     - status: queued / shadow / sent / approved / failed / skipped
     - the error, if any
     - the email that was tagged
   - A unique index on company + bill, so a bill can't be approved twice.
   - A `bill_approval_settings` row.
   - Then `push`, and check it reached Supabase (it didn't automatically on 24 Nov).
3. **Which bills to list** (`lib/bill-approvals.ts`): draft and awaiting-approval (`DRAFT`, `SUBMITTED`) supplier bills from all five companies. These come through the gateway, using the read the bill coding plan already makes, with a short cache. Each bill is joined to:
   - its bill coding review (coded or held)
   - the invoice reading (`document_readings`: total, credit note, bank details)
   - the inbox check result (`invoice_intake_checks`)
   - the accounts@ email (`trackBills`, which the pay run already uses)
4. **Checks before approval.** Hard blocks stop approval; warnings show but allow it.
   - **Hard blocks:**
     - bill coding has held lines
     - no supplier on the bill
     - a line has no account code
     - the total is £0 or less
     - over the amount limit
     - the invoice total differs from Xero's
     - the inbox check bounced it
   - **Warnings:**
     - no invoice email found
     - read as a credit note
     - same supplier and amount as another bill
     - supplier bank details missing or not verified (so it won't be Ready in the pay run yet)

## Phase 2: the screen

5. **To approve tab** (`pages/finance/`):
   - A table showing company, supplier, number, due date, total and checks, with a link to the invoice email and a link to the bill in Xero.
   - Tick boxes and an **Approve selected** button. It's only shown to approvers, and the server checks too.
   - A **Send to Xero** strip showing the number queued and the last result.
   - A test-mode banner while test mode is on.
6. **Settings panel:** approvers, amount limit and mode, audit-logged.
7. **Required extras** (CLAUDE.md):
   - Register the route twice in `App.tsx` and add `?tab=approve` to the Supplier bills tabs.
   - Add a "Bills to approve" count and link on the Overview, a `*Strip` that still works when the count is 0.
   - Write the help text in `help-content.ts`.

## Phase 3: n8n and Xero

8. **New workflow** `n8n/Hinkley Approve bills (PMS-controlled).json`:
   - A webhook trigger, which checks a new key, `N8N_APPROVE_WEBHOOK_KEY`.
   - For each company:
     - read the bills fresh
     - skip any whose status or total changed since approval
     - send one `POST /Invoices` with `Status: AUTHORISED` for all of that company's bills
   - Then post the results back to the app.
   - It uses the same Xero credential as Route A, which already writes bills.
9. **Server side:**
   - `readApproveWebhookEnv()` (`N8N_APPROVE_WEBHOOK_URL`/`KEY`).
   - `sendApprovals()` sends up to 50 bills per call.
   - The result handler marks each bill approved or failed, tags the accounts@ email Red (`graphSend` PATCH, like `tagUploaded`), clears the To pay cache so the bill shows in New pay run, and writes `audit_log`.
10. **Catching misses:** a daily `pg_cron` job (`scheduled-syncs.sql`) resends anything left "sent" for over an hour, using one n8n run. If n8n is down or over its limit, the approval stays queued and nothing is lost.

## Phase 4: test, then go live

11. **Test mode for about a week.** Staff approve in the app and still approve in Xero as usual. Compare what the app would have approved with what was actually approved.
12. **Live on one bill:** approve a low-value Hinkley Homes Ltd bill. Check it's Approved in Xero, the email is tagged Red, and it shows in New pay run.
13. **Switch on for everyone in the list.** Update `replit.md` and the help text, and tell Michelle she no longer needs to tag Red for bills approved in the app.

## Risks and how they're handled

- **Bill edited in Xero after approval:** n8n compares the total and `UpdatedDateUTC` and skips the bill with "Changed in Xero, check again".
- **Approved in both places:** the app only lists DRAFT and SUBMITTED bills, and n8n re-checks the status before writing.
- **Xero rejects the approval** (for example a missing account code or a locked period): Xero's message is saved and shown on the row.
- **n8n execution limit:** one run per Send click, plus at most one daily retry.
- **Who did it:** Xero records the approval as made by the n8n connection, so the app's audit log is where the person is recorded.

## Out of scope

- Paying without a Xero bill (pro-formas like AO Business's).
- Creating draft bills from Passed invoices. This is a natural next step once approvals work, because Route A already writes draft bills.
