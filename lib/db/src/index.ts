import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";
import { databaseUrl } from "./database-url";

const { Pool } = pg;

// Replit reserves DATABASE_URL for its built-in Postgres, so the Supabase
// connection string lives under its own name (see database-url.ts).
export function isDatabaseConfigured(): boolean {
  return Boolean(databaseUrl());
}

let instance: { pool: pg.Pool; db: NodePgDatabase<typeof schema> } | undefined;

// Connects on first use so the API still starts (and non-database routes keep
// working) when SUPABASE_DATABASE_URL is missing.
function connect() {
  if (instance) return instance;
  const connectionString = databaseUrl();
  if (!connectionString) {
    throw new Error(
      "SUPABASE_DATABASE_URL (or DATABASE_REGION with SUPABASE_DATABASE_URL_LONDON / _SEOUL) must be set to the Supabase session pooler connection string.",
    );
  }
  // Session-pooler slots are shared and limited; a few connections is plenty here.
  const pool = new Pool({ connectionString, max: 5, idleTimeoutMillis: 30_000 });
  instance = { pool, db: drizzle(pool, { schema }) };
  return instance;
}

export function getDb(): NodePgDatabase<typeof schema> {
  return connect().db;
}

export function getPool(): pg.Pool {
  return connect().pool;
}

export * from "./schema";
export { databaseLocation } from "./database-url";
