import { Database } from "bun:sqlite";
import { schemaFor, sqlitePathFor } from "../src/store.ts";

export interface StoredEvent { readonly position: number; readonly stream_id: string; readonly event_type: string; readonly run_id: string | null; readonly correlation_id: string }

/** Every event the app under test has on record, in order, whichever store it runs on: SQLite here, PostgreSQL in CI. */
export async function storedEvents(app: { readonly home: string }): Promise<StoredEvent[]> {
  const columns = "position, stream_id, event_type, run_id, correlation_id";
  if (process.env.COGNATE_POSTGRES_URL) {
    const sql = new Bun.SQL(process.env.COGNATE_POSTGRES_URL, { max: 1 });
    try { return (await sql.unsafe(`SELECT ${columns} FROM "${schemaFor(app.home, "harness")}".events ORDER BY position`)).map((e: StoredEvent) => ({ ...e, position: Number(e.position) })); }
    finally { await sql.close(); }
  }
  const db = new Database(sqlitePathFor(app.home), { readonly: true });
  try { return db.query(`SELECT ${columns} FROM events ORDER BY position`).all() as StoredEvent[]; } finally { db.close(); }
}
