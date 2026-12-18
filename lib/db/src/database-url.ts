// Which Supabase database the app uses (18 Dec 2026, for the Seoul -> London move).
// DATABASE_REGION=london|seoul picks SUPABASE_DATABASE_URL_LONDON or _SEOUL; without
// it the single SUPABASE_DATABASE_URL is used. A region named but not set gives no
// database rather than falling back, so the app never writes to the wrong one.
// No imports: drizzle.config.ts loads this too.

const REGIONS = { london: "eu-west-2", seoul: "ap-northeast-2" } as const;
type Region = keyof typeof REGIONS;

const env = (name: string) => process.env[name]?.trim() || undefined;

export function chosenDatabaseRegion(): Region | "invalid" | undefined {
  const value = env("DATABASE_REGION")?.toLowerCase();
  if (!value) return undefined;
  return value in REGIONS ? (value as Region) : "invalid";
}

export function databaseUrl(): string | undefined {
  const region = chosenDatabaseRegion();
  if (region === "invalid") return undefined;
  return region ? env(`SUPABASE_DATABASE_URL_${region.toUpperCase()}`) : env("SUPABASE_DATABASE_URL");
}

// For Settings: where the database is, read from the pooler host. Never returns the URL.
export function databaseLocation(): { state: "ok" | "partial" | "off"; detail: string } {
  const region = chosenDatabaseRegion();
  if (region === "invalid") return { state: "off", detail: "DATABASE_REGION must be london or seoul" };
  const url = databaseUrl();
  if (!url) return { state: "off", detail: region ? `SUPABASE_DATABASE_URL_${region.toUpperCase()} isn't set` : "Not set up" };
  let host = "";
  try { host = new URL(url).hostname; } catch { return { state: "off", detail: "The database address can't be read" }; }
  const found = (Object.keys(REGIONS) as Region[]).find((name) => host.includes(`-${REGIONS[name]}.`));
  const label = found ? `${found[0].toUpperCase()}${found.slice(1)} (${REGIONS[found]})` : "an unknown region";
  if (region && found !== region) return { state: "partial", detail: `DATABASE_REGION says ${region}, but the address is in ${label}` };
  return { state: found ? "ok" : "partial", detail: `Connected to ${label}` };
}
