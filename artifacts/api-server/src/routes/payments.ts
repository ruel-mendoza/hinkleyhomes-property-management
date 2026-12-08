import { Router, type IRouter } from "express";
import { auditLogTable, getDb, isDatabaseConfigured } from "@workspace/db";
import { CreateTellerooFileBody, CreateTellerooFileResponse, GetPayRunCandidatesResponse, GetPayRunsResponse, GetTellerooByCompanyQueryParams, GetTellerooByCompanyResponse, GetTellerooByMonthQueryParams, GetTellerooByMonthResponse, GetTellerooSendResponse, SendTellerooPayRunBody, SendTellerooPayRunResponse, UpdateTellerooSendSettingsBody, UpdateTellerooSendSettingsResponse } from "@workspace/api-zod";
import { readXeroGatewayEnv } from "../lib/integrations-env";
import { buildTellerooFile, payRunCandidates, TellerooFileError } from "../lib/telleroo-file";
import { payRuns, tellerooByCompany, tellerooByMonths } from "../lib/telleroo-pay-runs";
import { sendTellerooPayRun, TellerooSendError, tellerooSendStatus, updateTellerooSendSettings } from "../lib/telleroo-send";

// Supplier payments: Telleroo pay runs (read-only, from Supabase; see
// lib/telleroo-pay-runs.ts) and the Telleroo upload file built from Xero bills
// (lib/telleroo-file.ts).
const router: IRouter = Router();

router.get("/payments/pay-runs", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "The database isn't configured, so pay runs can't be shown." });
    return;
  }
  try {
    res.json(GetPayRunsResponse.parse(await payRuns()));
  } catch (error) {
    req.log.error({ err: error }, "Pay runs could not be read");
    res.status(500).json({ error: "Pay runs could not be loaded. Try again in a moment." });
  }
});

// Accounts > Month-end checklist: Telleroo payments in a month, per company.
router.get("/payments/telleroo-by-company", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "The database isn't configured, so Telleroo payments can't be shown." });
    return;
  }
  const query = GetTellerooByCompanyQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: "Give the month as YYYY-MM." });
    return;
  }
  try {
    res.json(GetTellerooByCompanyResponse.parse(await tellerooByCompany(query.data.month)));
  } catch (error) {
    req.log.error({ err: error }, "Telleroo totals per company could not be read");
    res.status(500).json({ error: "Telleroo payments could not be loaded. Try again in a moment." });
  }
});

// Accounts > Profit & loss: Telleroo payments per company for the last N UK months.
router.get("/payments/telleroo-by-month", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "The database isn't configured, so Telleroo payments can't be shown." });
    return;
  }
  const query = GetTellerooByMonthQueryParams.safeParse(req.query);
  const count = query.success ? query.data.months ?? 6 : 6;
  const now = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date()).slice(0, 7);
  const [year, month] = now.split("-").map(Number) as [number, number];
  const months = Array.from({ length: count }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1 - (count - 1 - index), 1));
    return date.toISOString().slice(0, 7);
  });
  try {
    res.json(GetTellerooByMonthResponse.parse({ months: await tellerooByMonths(months) }));
  } catch (error) {
    req.log.error({ err: error }, "Telleroo totals per month could not be read");
    res.status(500).json({ error: "Telleroo payments could not be loaded. Try again in a moment." });
  }
});

// New pay run: approved bills and whether each can be paid through Telleroo now.
router.get("/payments/pay-run-candidates", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured() || readXeroGatewayEnv().status !== "configured") {
    res.status(503).json({ error: "The database or the Xero connection isn't set up, so bills can't be listed." });
    return;
  }
  try {
    res.json(GetPayRunCandidatesResponse.parse(await payRunCandidates((res.locals.staff as { email?: string } | undefined)?.email ?? null)));
  } catch (error) {
    req.log.error({ err: error }, "Pay run bills could not be read");
    res.status(502).json({ error: "Bills couldn't be read from Xero. Try again in a minute." });
  }
});

router.post("/payments/telleroo-file", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured() || readXeroGatewayEnv().status !== "configured") {
    res.status(503).json({ error: "The database or the Xero connection isn't set up, so the file can't be made." });
    return;
  }
  const body = CreateTellerooFileBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Choose between 1 and 200 bills." });
    return;
  }
  const staff = res.locals.staff as { userId?: string; email?: string } | undefined;
  try {
    const file = await buildTellerooFile({ ...body.data, staffEmail: staff?.email ?? null });
    // Logged without bank details: which bills went into which file, and the total.
    await getDb()
      .insert(auditLogTable)
      .values({
        actorEmail: staff?.email ?? null,
        actorUserId: staff?.userId ?? null,
        action: "telleroo_file.download",
        tableName: "telleroo_file_bills",
        recordId: file.fileName,
        before: null,
        after: {
          total: file.total,
          included: file.included.map(({ company, supplier, number, amount }) => ({ company, supplier, number, amount })),
          skipped: file.skipped.map(({ company, supplier, number, reason }) => ({ company, supplier, number, reason })),
          // Bills paid again on purpose: the person ticked that they'd checked these weren't paid.
          repeated: file.repeated,
        },
        requestId: req.id !== undefined && req.id !== null ? String(req.id) : null,
        ipAddress: req.ip ?? null,
      })
      .catch((error: unknown) => req.log.error({ err: error }, "Could not write the audit log entry"));
    res.json(CreateTellerooFileResponse.parse({ ...file, repeated: undefined }));
  } catch (error) {
    req.log.warn({ err: error }, "Telleroo file could not be made");
    res.status(error instanceof TellerooFileError ? 400 : 502).json({ error: error instanceof TellerooFileError ? error.message : "Xero couldn't be read to check the bills. Try again in a minute." });
  }
});

// New pay run > Send to Telleroo (lib/telleroo-send.ts): test mode by default.
const staffOf = (res: { locals: Record<string, unknown> }) => {
  const staff = res.locals.staff as { userId?: string; email?: string } | undefined;
  return { email: staff?.email ?? "", userId: staff?.userId ?? null };
};
const requestOf = (req: { id?: unknown; ip?: string }) => ({ requestId: req.id !== undefined && req.id !== null ? String(req.id) : null, ipAddress: req.ip ?? null });

router.get("/payments/telleroo-send", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "The database isn't configured." });
    return;
  }
  try {
    res.json(GetTellerooSendResponse.parse(await tellerooSendStatus(staffOf(res).email || null)));
  } catch (error) {
    req.log.error({ err: error }, "Send to Telleroo status could not be read");
    res.status(500).json({ error: "Send to Telleroo couldn't be loaded. Try again in a moment." });
  }
});

router.put("/payments/telleroo-send/settings", async (req, res): Promise<void> => {
  const body = UpdateTellerooSendSettingsBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Choose test mode or live." });
    return;
  }
  try {
    res.json(UpdateTellerooSendSettingsResponse.parse(await updateTellerooSendSettings(body.data.mode, staffOf(res), requestOf(req))));
  } catch (error) {
    if (error instanceof TellerooSendError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    req.log.error({ err: error }, "Send to Telleroo settings could not be saved");
    res.status(500).json({ error: "The setting couldn't be saved. Try again in a moment." });
  }
});

router.post("/payments/telleroo-send", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured() || readXeroGatewayEnv().status !== "configured") {
    res.status(503).json({ error: "The database or the Xero connection isn't set up, so the pay run can't be sent." });
    return;
  }
  const body = SendTellerooPayRunBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Choose between 1 and 200 bills and whether the payees are businesses or people." });
    return;
  }
  try {
    res.json(SendTellerooPayRunResponse.parse(await sendTellerooPayRun(body.data, staffOf(res), requestOf(req))));
  } catch (error) {
    if (error instanceof TellerooSendError || error instanceof TellerooFileError) {
      res.status(error instanceof TellerooSendError ? error.status : 400).json({ error: error.message });
      return;
    }
    req.log.warn({ err: error }, "Pay run could not be sent to Telleroo");
    res.status(502).json({ error: "Xero couldn't be read to check the bills. Try again in a minute." });
  }
});

export default router;
