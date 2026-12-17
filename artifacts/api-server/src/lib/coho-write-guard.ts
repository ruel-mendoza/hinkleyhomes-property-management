import { eq, sql } from "drizzle-orm";
import { cohoWriteGuardsTable, getDb } from "@workspace/db";

// Shared by every server instance (in Postgres, not memory): true if this key was
// free and is now blocked for ms, false if someone else holds it.
export async function claimCohoWrite(key: string, ms: number): Promise<boolean> {
  const t = cohoWriteGuardsTable;
  const until = new Date(Date.now() + ms);
  const rows = await getDb()
    .insert(t)
    .values({ key, blockedUntil: until })
    .onConflictDoUpdate({ target: t.key, set: { blockedUntil: until }, setWhere: sql`${t.blockedUntil} < now()` })
    .returning({ key: t.key });
  return rows.length > 0;
}

export async function releaseCohoWrite(key: string): Promise<void> {
  await getDb().delete(cohoWriteGuardsTable).where(eq(cohoWriteGuardsTable.key, key));
}
