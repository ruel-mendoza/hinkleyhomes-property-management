import { defineConfig } from "drizzle-kit";
import path from "path";
import { databaseUrl } from "./src/database-url";

// Same choice as the app, so a push always goes to the database the app uses.
const url = databaseUrl();
if (!url) {
  throw new Error("SUPABASE_DATABASE_URL (or DATABASE_REGION with SUPABASE_DATABASE_URL_LONDON / _SEOUL) must be set to the Supabase connection string");
}

export default defineConfig({
  // drizzle-kit globs this path, so it needs forward slashes on Windows too.
  schema: path.join(__dirname, "./src/schema/index.ts").replaceAll("\\", "/"),
  dialect: "postgresql",
  // Tables in the database that this app doesn't own (copies of the old n8n
  // Route A CSV files): the push leaves them alone instead of offering to drop them.
  tablesFilter: ["!reading_cache", "!invoice_runs"],
  dbCredentials: {
    url,
  },
});
