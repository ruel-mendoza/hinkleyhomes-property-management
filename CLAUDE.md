# CLAUDE.md

Hinkley Homes PMS: an internal, staff-only property operations app for Hinkley Homes Group. It sits beside COHO (HMO lettings), Xero (the ledger, one org per group company) and n8n (schedules, email intake, writes to Xero). Read `AGENTS.md` for the business rules (single tenant, `entity_id` on properties, Xero owns money). Read `replit.md` for the detailed notes on each feature and integration. Update it when you change how a feature works.

## User preferences (always apply)

- **Clean UI.** Every page should be calm and easy to scan. Use one clear page header, panels with a title and a short caption, a small set of metrics, plain-English labels and UK dates and money (`en-GB`, `£`). Don't add clutter, repeat the same figure, use heavy colour, or show raw API field names. When you add something, look for something to take away or combine.
- **Every section needs a quick-access entry on the Overview** (`/dashboard`, the `Overview` component in `artifacts/hinkley-pms/src/App.tsx`). Each sidebar page, and each new page or tab you add, must be reachable from the Overview through a compact card or strip that shows its key figure, or at least a link. Use the existing pattern: a `*Strip` component exported from the page file (`PerformanceStrip`, `ReceivablesStrip`, `MoneyTrend`) and placed in `Overview`, or a `Link`/`button` in a panel head. The link must work even when there is nothing to report. A link that only appears in Needs attention doesn't count.
  - Every sidebar page has an Overview entry (3 Dec 2026). Properties, Compliance and Property aliases are on `PropertiesStrip`; each Supplier bills tab (For review, Bill coding, To approve, To pay, Alerts, Pay runs) is a linked figure on `SupplierBillsStrip`; Actions, Maintenance and Calendar are buttons on "Coming up in COHO". Keep it that way when adding a page or tab.
- **Every page has a short how-to behind the ? button in the top bar** (`components/help/help-content.ts`, keyed by path and `?tab=`). The how-to covers what the page is for, 3 to 5 steps and a tip, written for non-technical staff. When you add a page or tab, or change how one works, add or update its entry.
- Copy should be short and plain, written for office staff rather than developers. Commit messages are a single plain sentence describing the user-visible change.

## Repo layout (pnpm workspace, Node 24, TS 5.9)

| Path | What it is |
| --- | --- |
| `artifacts/hinkley-pms` | React 19 + Vite 7 SPA (wouter routing, TanStack Query, Clerk auth, Tailwind 4 + hand-written CSS, lucide icons, Recharts). |
| `artifacts/api-server` | Express 5 API, bundled with esbuild (`build.mjs`) to `dist/index.mjs`. Routes are in `src/routes`, logic in `src/lib`. |
| `artifacts/mockup-sandbox` | Replit "Canvas" UI mockup sandbox (`/__mockup`). It isn't part of the product. |
| `lib/api-spec/openapi.yaml` | **The source of truth for the API contract.** Orval generates the two packages below from it. |
| `lib/api-client-react` | Generated React Query hooks (`useGetX`, `getGetXQueryKey`) plus `custom-fetch.ts`. Don't edit `src/generated`. |
| `lib/api-zod` | Generated Zod schemas the server uses for validation. Don't edit `src/generated`. |
| `lib/db` | Drizzle schema (`src/schema/*.ts`), seed and import scripts, `sql/n8n-intake-writer.sql`. |
| `n8n/*.json` | Exported n8n workflows (Xero gateway, daily checks, reminders, bill coding / Route A, COHO syncs, intake). Re-paste them into n8n after you edit them. |
| `scripts/` | Workspace scripts and `post-merge.sh`. |
| `import/` | Git-ignored CSV drop folder for `import:route-a`. |

## Commands

```sh
pnpm install                                         # pnpm only (preinstall blocks npm/yarn)
pnpm --filter @workspace/api-server run dev          # API (build + start)
pnpm --filter @workspace/hinkley-pms run dev         # web app (Vite; needs PORT and BASE_PATH env)
pnpm run typecheck                                   # all packages, the main check (there is no test suite)
pnpm run build                                       # typecheck + build everything
pnpm --filter @workspace/api-spec run codegen        # after editing openapi.yaml
pnpm --filter @workspace/db run push                 # apply Drizzle schema to Supabase (dev)
pnpm --filter @workspace/db run seed:entities        # seed the Xero companies into entities
pnpm --filter @workspace/db run import:route-a       # import old Route A CSVs from import/
```

If `pnpm` isn't on PATH (some local Windows machines), run the workspace binaries directly: `lib/api-spec/node_modules/.bin/orval --config ./orval.config.ts` from `lib/api-spec`, then `node_modules/.bin/tsc --build` at the root and the root's `tsc -p tsconfig.json --noEmit` in each artifact (the artifacts have no `tsc` of their own).

Env names are documented in `.env.example`, and the values go in Replit Secrets. The DB uses `SUPABASE_DATABASE_URL` with the **session pooler** host. `DATABASE_URL` is reserved by Replit and isn't used.

## How a feature is built (follow this order)

1. Add or change the endpoint and schemas in `lib/api-spec/openapi.yaml`, then run codegen.
2. Add a table, if one is needed, in `lib/db/src/schema/<area>.ts` and export it from `schema/index.ts`, then `push`. Follow the `supabase-postgres-best-practices` skill. Replit's `scripts/post-merge.sh` also runs `push` when it pulls, so a new table reaches Supabase on deploy.
3. Write the server logic in `artifacts/api-server/src/lib/*.ts` and a thin route in `src/routes/*.ts` registered in `routes/index.ts`.
4. Build the page in `artifacts/hinkley-pms/src/pages/<area>/` with its own `<area>.css`. Use the generated hooks, never hand-written `fetch`.
5. Register the route **twice** in `App.tsx`: in the `AppShell` `<Switch>` and in the outer `Router` (`component={ProtectedCRM}`). Add the sidebar entry to `navGroups`.
6. **Add its quick-access entry on the Overview** (see User preferences). Add its how-to to `components/help/help-content.ts`.
7. Run `pnpm run typecheck`. Document the feature in `replit.md`.

## Architecture and rules

- **Auth.** Clerk on both sides, passwordless: staff sign in with an emailed code and get a 7-day session (Clerk dashboard settings, see `replit.md`). Only `@hinkleyhomes.co.uk` emails get in, plus any exact addresses in the `STAFF_EMAIL_EXCEPTIONS` secret (the outside bookkeeper; never put personal addresses in the code or in a `VITE_` variable, which anyone can read) (`isAllowedStaffEmail` in the API; the web app only knows the company domain and asks `GET /api/auth/access` about anyone else). `requireStaffAccess` sets `res.locals.staff` (`{ userId, email }`) for audit logging.
- **Route order in `routes/index.ts` matters.** Health, auth, `integrationsRouter` (machine endpoints that check the `X-Hinkley-Sync-Key` header against `PMS_SYNC_KEY`) and `publicListingsRouter` (`/widget`) come *before* `requireStaffAccess`. Everything else comes after it.
- **COHO.** Called server-side only (`lib/coho-api.ts`, `COHO_API_KEY`). Most reads are cached in memory for 5–60 min. COHO wants SCREAMING_SNAKE statuses on write but returns camelCase. Its dates are UK midnight, so read them in Europe/London time. Spec: https://api.coho.life/openapi/public-1.1.json (a copy is in `attached_assets/`). The staff web app is at **https://coho.life/**; `app.coho.life` is unreachable, so never link to it.
  - **Rent matching can't be done through the API** (checked against the live spec, 29 Oct 2026). `/transactions/items` and `/transactions/overview` are read-only, and no endpoint links a bank line to rent. `POST /rent-due-records/{guid}/payments` and `PATCH /rent-payments/{guid}` record or assign a payment but leave the bank line Unmatched, so a later reconcile in COHO would count the rent twice. Don't use them for matching. Staff reconcile in COHO (Transactions → Reconcile transactions).
  - **Rent ready to match** (`lib/rent-matching.ts`, `lib/rent-match-actions.ts`). The app suggests which unmatched bank line pays an overdue tenancy (same amount, or a reference naming the property and an amount between half and 110% of what's overdue; received from 7 days before the due date). It raises a custom COHO action for each suggestion and completes it once COHO shows the line matched. `rent_match_actions` allows one action per bank line and tenancy, and each run raises at most 20. It runs hourly from n8n (`n8n/coho-rent-match-actions.workflow.json`) and from the bank feed's **Add to COHO actions** button. The sidebar shows the count on Rent bank feed.
  - **Right to rent checks** (15 Dec 2026, `lib/right-to-rent.ts`): staff named in `RIGHT_TO_RENT_STAFF` can upload ID documents and record a check from a Right to Rent action. COHO can't delete a check through its API, so keep the review step and the repeat guard. The files are never stored by the app.
  - **Rent reviews** (15 Dec 2026, `lib/rent-review.ts`): staff named in `RENT_REVIEW_STAFF` can record a tenancy's rent review from a rent review action, which can change the rent from a chosen date. It doesn't send a Section 13 notice. Keep the review step and the repeat guard.
  - **Compliance records** (16 Dec 2026, `lib/compliance-records.ts`): staff named in `COMPLIANCE_STAFF` can add certificates, fire and safety tests and inspections from the Compliance page or a compliance action. COHO can't delete them through its API, so keep the review step and the repeat guards.
  - `VITE_COHO_TRANSACTIONS_URL` is the target of the bank feed's COHO buttons (default `https://coho.life/`). It's built into the page, so changing it needs a rebuild.
- **Xero.** Reads: since 8 Dec 2026 the app has its own read-only Xero login on a Xero app used only by the PMS (`lib/xero-direct.ts`, tokens AES-256-GCM encrypted in `xero_oauth`, connected from Settings > Xero connection). Every read still goes through `xeroGatewayRequest` (`lib/xero-gateway.ts`), which reads Xero directly (`lib/xero-read.ts`, the same allowlist as the gateway) for the companies that login covers and falls back to the n8n gateway webhook (`N8N_XERO_GATEWAY_URL` / `N8N_XERO_GATEWAY_KEY`) otherwise. The 30-minute Xero snapshot runs in the app from pg_cron (`lib/xero-snapshot-run.ts`) once all five companies are connected. Writes (draft bills, approvals, reminders, notes) are still done by n8n, after the app plans them. Shadow and test modes are on by default. Keep it that way unless the user asks otherwise.
- **Smoobu** (Hinkley Homes Stays) is the source of truth for serviced accommodation; PriceLabs, ChargeAutomation, RentalNinja and the OTAs all connect to it. The app reads it **directly** with the signed key (`SMOOBU_API_KEY` / `SMOOBU_API_SECRET` in Replit Secrets), by the user's choice (17 Nov 2026), because every read through the n8n Smoobu gateway cost an n8n execution; the gateway is only used when the secret isn't set. It is **read-only** towards Smoobu (`lib/smoobu-api.ts` only does GETs): never write bookings, rates or availability. The one exception, by the user's choice (10 Dec 2026), is a guest reply typed by staff on the Messages page (`lib/smoobu-reply.ts`): it uses its own signed key (`SMOOBU_SEND_KEY` / `SMOOBU_SEND_SECRET`), is off unless `SMOOBU_REPLIES_MODE` is test or live, re-reads the conversation first and is never retried. Don't add any other Smoobu write. Webhooks arrive through n8n and are re-read from Smoobu, never trusted.
  - Docs: https://docs.smoobu.com/ (one long page). The old `Api-Key` header ended on 31 Oct 2026. The gateway signs every call with the HMAC key in the n8n Variables `SMOOBU_API_KEY` / `SMOOBU_API_SECRET` (Settings node `useSignedKey: true`, live and tested 28 Oct 2026). The key needs the **Guest Data (PII)** permission, or guest names come back blank.
  - `/api/threads` returns 10 threads a page, newest first, unless `page_size` is sent (checked 12 Nov 2026). It has one account-wide `unread_messages` total and no unread count or sender per thread. The message text is `latest_message.text_content`. Bookings return `modifiedAt` (camelCase).
  - Availability (`GET /api/rates`) is always read directly (`smoobuGet(..., { direct: true })`), because the gateway doesn't allow it.
  - `n8n/smoobu-get-all-bookings.workflow.json` is a manual export tool that the app doesn't use. It can't be published because it only has a manual trigger.
- **ChargeAutomation** (guest payments, deposits, ID and online check-in for Stays) is also **read-only**: its webhooks come through n8n into `guest_checks` / `payments` (`lib/guest-checks.ts`), and reads go through the n8n ChargeAutomation gateway, which holds the credentials as n8n Variables. Never charge, refund, release deposits or create bookings in it, and don't sync bookings or properties from it (Smoobu feeds it).
  - Docs: https://api.chargeautomation.com/docs (the root URL 404s). Booking ids can contain hyphens (`1079-14567017`).
  - Open issues from the 28 Oct 2026 audit:
    - The gateway's `\d{1,20}` booking-id pattern blocks those ids, so online check-in is recorded without the confirming read.
    - Whether `pms_booking_id` really holds the Smoobu booking id is unverified, and the webhook and list-sync paths pick the id differently.
    - Payment and deposit webhooks aren't re-checked with `verify-payment-request`.
    - There are no events for deposit release, refunds or cancellations.
- **Scheduled syncs** (COHO actions, rent-match actions, Smoobu catch-up, COHO unit snapshot, Xero daily checks) are run by Supabase `pg_cron` + `pg_net` (`lib/db/sql/scheduled-syncs.sql`, run by hand in the SQL editor), not n8n, so they don't count towards n8n's execution limit. Keep n8n for email, Xero writes, OAuth and incoming webhooks.
- **Postgres (Supabase)** holds operational state: the property register and aliases, `coho_actions` / `coho_unit_snapshots` mirrors, follow-ups, reminders, bill coding reviews, `exception_queue`, `integration_sync_runs`, `audit_log`, `staff_presence`.
- **Audit logging.** Any staff change to follow-ups, aliases, settings, COHO actions or supplier bank details writes to `audit_log` with the staff email.
- **Privacy.** Only send the browser what a page needs. That means tenant names but not contact details, bank account numbers cut to the last 4 digits, and no house numbers on the public widget.
- **Selected property.** The top bar picks a COHO property. Pages take a `selectedPropertyReference` prop and filter by it.

## UI conventions (artifacts/hinkley-pms)

- **The app is dark-only ("Hinkley night desk").** `src/index.css` redefines `:root` and the panel, table and button colours further down the file. Use the existing classes (`panel`, `panel-head`, `panel-title`, `panel-caption`, `metric-small`, `metric-row2`, `button`, `button primary`, `status <state>`, `empty-state`, `table-wrap`) before inventing new ones.
- Fonts are DM Sans for body text and Manrope for the brand. Text is **12px minimum**. Panels are `#192538` and the accent is teal (`#267966` / `#79cdb0`). Chart colours are blue `#3987e5` and orange `#d95926`, through `components/charts/MonthlyBars.tsx`.
- Each page has a header (eyebrow, title, subtitle, actions on the right), metrics, then panels. Every panel handles not-configured, loading, error and empty states with `empty-state`.
- Page CSS lives next to the page and uses a page prefix (e.g. `hh-` on the overview). Check that layouts work at the 1100 / 760 / 460px breakpoints. Wide tables go in `.table-wrap`.
- `components/ui/*` are shadcn primitives. Use them for dialogs, tooltips and popovers.
- Existing files use dense, single-line JSX (see `App.tsx`). Match the style of the file you're editing.

## Gotchas

- `AGENTS.md` says 6 group entities, but the code seeds and reads **5 Xero orgs**. Management and Stays have no property money (see notes in `routes/money.ts`).
- In dev, Vite proxies `/api` to the API server. If an API call fails only in the preview, check the proxy before the endpoint.
- After a React version bump, clear Vite's optimized deps cache before chasing "invalid hook call" errors.
- Xero reports (`profitAndLoss`, `bankSummary`, …) need the separate n8n credential "Xero reports" with `accounting.reports.read`.
- Agent notes from earlier Replit sessions are in `.agents/memory/`.
