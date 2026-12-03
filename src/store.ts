// Store selection for Cognate Workbench: SQLite (`<home>/workbench.sqlite`) by default via
// `@godspeedai/cognate-store-sqlite`, with PostgreSQL retained strictly as an explicit opt-in via
// `COGNATE_POSTGRES_URL` (or `COGNATE_PG0_OPT_IN=1` for legacy bundled/dev pg0).
//
// For PostgreSQL, the schema is derived deterministically from the app's data path, so a given
// data directory always maps to the same database (restart persistence) while different directories
// (e.g. each test's mkdtemp directory) map to isolated schemas with no cross-test contamination.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RuntimeStoreConfig } from "@godspeedai/cognate-runtime-bun";
import { resolvePg0Url } from "@godspeedai/cognate-store-postgres";

const MAX_IDENTIFIER_BYTES = 63; // PostgreSQL's identifier limit
const HASH_CHARS = 10;

const sanitize = (text: string): string => text.replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();

/**
 * The schema a data directory maps to: `cognate_<app>_<readable tail>_<10 hex of sha256(resolved path)>`.
 * The readable tail is for operators; the hash is what keeps `/tmp/a-b` and `/tmp/a_b` (and two long
 * paths with the same last 40 characters) from sharing one schema. Always <= 63 bytes.
 */
export function schemaFor(dataPath: string, app = "harness"): string {
  const absolute = resolve(dataPath);
  const hash = createHash("sha256").update(absolute).digest("hex").slice(0, HASH_CHARS);
  const prefix = `cognate_${sanitize(app).slice(0, 16)}_`;
  const room = MAX_IDENTIFIER_BYTES - prefix.length - HASH_CHARS - 1;
  const tail = sanitize(absolute).slice(-room).replace(/^_+/, "");
  return `${prefix}${tail ? `${tail}_` : ""}${hash}`;
}

/**
 * The name installs used before the hash was added. It collapses punctuation and keeps only the last
 * 40 characters, so distinct homes could share it. Kept only to recognise (and keep using) a schema
 * that already exists under it.
 */
export function legacySchemaFor(dataPath: string, app = "harness"): string {
  const sanitized = dataPath.replace(/[^a-zA-Z0-9]/g, "_").slice(-40).replace(/^_+/, "").toLowerCase();
  return `cognate_${app}_${sanitized}`;
}

/**
 * Schemas are recomputed from the data path at every boot, never stored. An install created before the
 * hash was added already holds its data under the legacy name, so that name wins when the schema
 * exists in the target database; otherwise the hashed name is used.
 */
export async function resolveSchemaFor(dataPath: string, app: string, url: string): Promise<string> {
  const current = schemaFor(dataPath, app);
  const legacy = legacySchemaFor(dataPath, app);
  if (legacy === current) return current;
  const sql = new Bun.SQL(url, { max: 1 });
  try {
    const rows = await sql`SELECT 1 AS found FROM information_schema.schemata WHERE schema_name = ${legacy}`;
    return rows.length > 0 ? legacy : current;
  } finally {
    await sql.close();
  }
}

export function postgresUrl(): string {
  return process.env.COGNATE_POSTGRES_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres";
}

export const SQLITE_FILENAME = "workbench.sqlite";

export function sqlitePathFor(dataPath: string): string {
  return join(dataPath, SQLITE_FILENAME);
}

/** Explicit opt-in for legacy pg0 PostgreSQL persistence (`COGNATE_PG0_OPT_IN=1` or `true`). */
export function isPg0OptIn(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = env.COGNATE_PG0_OPT_IN?.trim().toLowerCase();
  return value === "1" || value === "true";
}

let bundledUrl: string | undefined;

/** Packaged opt-in installs resolve their bundled pg0 instance at boot (see `prepareBundledDatabase`) and hand its URL here. */
export function setBundledDatabaseUrl(url: string | undefined): void {
  bundledUrl = url;
}

/**
 * Store config for a data home:
 * - `COGNATE_POSTGRES_URL` explicitly set -> `{ postgres: { url, schema } }`
 * - `COGNATE_PG0_OPT_IN=1` -> `{ postgres }` (bundledUrl) or `{ postgresPg0 }`
 * - default -> `{ sqlite: { path: join(dataPath, "workbench.sqlite") } }`
 */
export function storeConfigFor(dataPath: string, app = "harness"): RuntimeStoreConfig {
  const externalUrl = process.env.COGNATE_POSTGRES_URL;
  if (externalUrl) {
    return { postgres: { url: externalUrl, schema: schemaFor(dataPath, app) } };
  }
  if (isPg0OptIn(process.env)) {
    const schema = schemaFor(dataPath, app);
    if (bundledUrl) return { postgres: { url: bundledUrl, schema } };
    return { postgresPg0: { name: process.env.COGNATE_PG0_NAME ?? "cognate-dev", schema } };
  }
  return { sqlite: { path: sqlitePathFor(dataPath) } };
}

/** Like `storeConfigFor`, but PostgreSQL homes honour an existing legacy-named schema (see `resolveSchemaFor`). */
export async function storeConfigForHome(dataPath: string, app = "harness"): Promise<RuntimeStoreConfig> {
  const externalUrl = process.env.COGNATE_POSTGRES_URL;
  if (externalUrl) {
    return { postgres: { url: externalUrl, schema: await resolveSchemaFor(dataPath, app, externalUrl) } };
  }
  if (isPg0OptIn(process.env)) {
    if (bundledUrl) {
      return { postgres: { url: bundledUrl, schema: await resolveSchemaFor(dataPath, app, bundledUrl) } };
    }
    const name = process.env.COGNATE_PG0_NAME ?? "cognate-dev";
    const pg0Url = await resolvePg0Url({ name });
    return { postgresPg0: { name, schema: await resolveSchemaFor(dataPath, app, pg0Url) } };
  }
  return { sqlite: { path: sqlitePathFor(dataPath) } };
}

export interface LegacyPg0Detection {
  readonly detected: boolean;
  readonly paths: readonly string[];
  readonly instanceName?: string;
  readonly dataDir?: string;
  readonly notice?: string;
}

/**
 * Inspects `home` for legacy bundled/local pg0 directories or metadata without starting or
 * probing pg0. Never throws: malformed metadata still surfaces as a detected legacy directory.
 */
export function detectLegacyPg0(home: string): LegacyPg0Detection {
  const candidates = [
    join(home, "database", "bundled.json"),
    join(home, "database", "data"),
    join(home, "pg0"),
  ];
  const paths: string[] = [];
  for (const candidate of candidates) {
    if (existsSync(candidate)) paths.push(candidate);
  }
  let instanceName: string | undefined;
  let dataDir: string | undefined;
  const bundledRecordPath = join(home, "database", "bundled.json");
  if (existsSync(bundledRecordPath)) {
    try {
      const parsed = JSON.parse(readFileSync(bundledRecordPath, "utf8")) as { name?: unknown; dataDir?: unknown };
      if (typeof parsed.name === "string" && parsed.name.length > 0) instanceName = parsed.name;
      if (typeof parsed.dataDir === "string" && parsed.dataDir.length > 0) {
        dataDir = parsed.dataDir;
        if (existsSync(dataDir) && !paths.includes(dataDir)) paths.push(dataDir);
      }
    } catch {
      // Corrupt bundled.json still counts as legacy pg0 state; keep detection non-blocking.
    }
  }
  if (paths.length === 0) {
    return { detected: false, paths: [] };
  }
  const locationText = paths.join(", ");
  const notice =
    `[cognate-workbench] NOTICE: legacy pg0 data detected at ${locationText}` +
    `${instanceName ? ` (instance "${instanceName}")` : ""}. ` +
    `Local Cell storage now defaults to SQLite (${sqlitePathFor(home)}), and pg0 is not launched automatically. ` +
    `Your legacy pg0 data was left untouched. To continue reading PostgreSQL directly, set COGNATE_POSTGRES_URL ` +
    `(or COGNATE_PG0_OPT_IN=1 for legacy pg0); for manual pg0 -> sqlite export, start your legacy pg0 instance, ` +
    `export your Postgres schema/data (e.g. pg_dump or Cognate store export), and import into workbench.sqlite.`;
  return {
    detected: true,
    paths,
    ...(instanceName ? { instanceName } : {}),
    ...(dataDir ? { dataDir } : {}),
    notice,
  };
}
