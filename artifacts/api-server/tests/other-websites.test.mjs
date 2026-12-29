import assert from "node:assert/strict";
import { after, test } from "node:test";
import { load } from "./stand-ins.mjs";

// The real server (src/app.ts): only the app's own pages can use it from a browser.
Object.assign(process.env, { CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from("test.clerk.accounts.dev$").toString("base64")}`, CLERK_SECRET_KEY: "sk_test_x", LOG_LEVEL: "silent" });
const { app } = await load("other-websites", `export { default as app } from "../app";`);
const server = app.listen(0);
after(() => server.close());
const call = (path, method, headers) => fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, ...(method === "POST" ? { body: "{}" } : {}) });
const OTHER = { Origin: "https://evil.example" };

test("other websites aren't given permission to read the API", async () => {
  for (const [path, method] of [["/healthz", "GET"], ["/bill-approvals", "OPTIONS"]]) {
    const response = await call(path, method, { ...OTHER, "Access-Control-Request-Method": "POST" });
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.equal(response.headers.get("access-control-allow-credentials"), null);
  }
});

test("changes sent from another website are refused before sign-in is checked", async () => {
  assert.equal((await call("/bill-approvals", "POST", { ...OTHER, "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await call("/bill-approvals", "POST", { ...OTHER, "Sec-Fetch-Site": "same-site" })).status, 403);
});

test("the app's own pages, servers and links still get through", async () => {
  assert.equal((await call("/bill-approvals", "POST", { "Sec-Fetch-Site": "same-origin" })).status, 401); // reached the sign-in check
  assert.equal((await call("/bill-approvals", "POST", {})).status, 401); // a server such as n8n
  assert.equal((await call("/healthz", "GET", { "Sec-Fetch-Site": "cross-site" })).status, 200); // a link from elsewhere
});

test("nobody can ask which email addresses are let in", async () => {
  process.env.STAFF_EMAIL_EXCEPTIONS = "outside@example.org";
  const ask = (email) => fetch(`http://127.0.0.1:${server.address().port}/api/auth/validate-signup-email`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });
  for (const email of ["outside@example.org", "stranger@example.org"]) assert.equal((await ask(email)).status, 401); // the same answer for both
  assert.equal((await call("/auth/access", "GET", {})).status, 401); // answers only about whoever is signed in
});
