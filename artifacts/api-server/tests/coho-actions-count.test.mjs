import assert from "node:assert/strict";
import test from "node:test";
import { load } from "./stand-ins.mjs";

const { openAction, actionOverdue, feedStart, PgDialect } = await load("coho-actions-count", `
  export { openAction, actionOverdue } from "./coho-actions-sync";
  export { feedStart } from "./rent-matching";
  export { PgDialect } from "drizzle-orm/pg-core";`);
const sqlOf = (condition) => new PgDialect().sqlToQuery(condition).sql;

test("open action counts leave out archived, snoozed and deleted actions and compliance reminders", () => {
  for (const part of ['"archived" =', '"snoozed" =', '"removed_from_coho_at" is null', "% add item"]) assert.ok(sqlOf(openAction).includes(part), part);
});

test("an action is overdue by UK day, so one due today isn't", () => {
  assert.match(sqlOf(actionOverdue), /at time zone 'Europe\/London'\)::date < \(now\(\) at time zone 'Europe\/London'\)::date/);
});

test("the rent feed starts on the 1st of the month 11 months ago", () => {
  assert.equal(feedStart("2026-12-31"), "2026-01-01");
  assert.equal(feedStart("2026-01-15"), "2025-02-01");
});
