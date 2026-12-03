import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@godspeedai/cognate-client";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { LOCAL_OPERATOR, startServer } from "../src/server.ts";
import { main as cliMain } from "../src/cli.ts";
import { detectLegacyPg0, setBundledDatabaseUrl, storeConfigFor, storeConfigForHome } from "../src/store.ts";
import { authorityGrantsComponent, classifyCapabilityStore } from "../src/capabilities/authorityGrants.ts";

const savedEnv = {
  COGNATE_POSTGRES_URL: process.env.COGNATE_POSTGRES_URL,
  COGNATE_PG0_OPT_IN: process.env.COGNATE_PG0_OPT_IN,
  COGNATE_PG0_NAME: process.env.COGNATE_PG0_NAME,
};

afterEach(() => {
  setBundledDatabaseUrl(undefined);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("T3 store selection (SQLite default, Postgres opt-in)", () => {
  test("storeConfigFor and storeConfigForHome default to workbench.sqlite when COGNATE_POSTGRES_URL is unset", async () => {
    delete process.env.COGNATE_POSTGRES_URL;
    delete process.env.COGNATE_PG0_OPT_IN;
    const home = await mkdtemp(join(tmpdir(), "wb-t3-store-"));
    try {
      const expected = { sqlite: { path: join(home, "workbench.sqlite") } };
      expect(storeConfigFor(home, "harness")).toEqual(expected);
      expect(await storeConfigForHome(home, "harness")).toEqual(expected);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("setting COGNATE_POSTGRES_URL selects postgres in storeConfigFor", async () => {
    process.env.COGNATE_POSTGRES_URL = "postgres://postgres:postgres@127.0.0.1:5432/postgres";
    delete process.env.COGNATE_PG0_OPT_IN;
    const home = await mkdtemp(join(tmpdir(), "wb-t3-pg-"));
    try {
      const config = storeConfigFor(home, "harness");
      expect(typeof config === "object" && "postgres" in config).toBe(true);
      if (typeof config === "object" && "postgres" in config) {
        expect(config.postgres.url).toBe("postgres://postgres:postgres@127.0.0.1:5432/postgres");
        expect(config.postgres.schema).toMatch(/^cognate_harness_/);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("COGNATE_PG0_OPT_IN=1 preserves pg0 store selection when COGNATE_POSTGRES_URL is unset", async () => {
    delete process.env.COGNATE_POSTGRES_URL;
    process.env.COGNATE_PG0_OPT_IN = "1";
    process.env.COGNATE_PG0_NAME = "legacy-pg0-optin";
    const home = await mkdtemp(join(tmpdir(), "wb-t3-pg0-optin-"));
    try {
      const config = storeConfigFor(home, "harness");
      expect(typeof config === "object" && "postgresPg0" in config).toBe(true);
      if (typeof config === "object" && "postgresPg0" in config) {
        expect(config.postgresPg0.name).toBe("legacy-pg0-optin");
      }

      setBundledDatabaseUrl("postgres://postgres:pw@127.0.0.1:5544/postgres");
      const bundledConfig = storeConfigFor(home, "harness");
      expect(typeof bundledConfig === "object" && "postgres" in bundledConfig).toBe(true);
      if (typeof bundledConfig === "object" && "postgres" in bundledConfig) {
        expect(bundledConfig.postgres.url).toBe("postgres://postgres:pw@127.0.0.1:5544/postgres");
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("T3 legacy pg0 detection", () => {
  test("clean home reports detected: false and no notice", async () => {
    const home = await mkdtemp(join(tmpdir(), "wb-t3-clean-"));
    try {
      const result = detectLegacyPg0(home);
      expect(result.detected).toBe(false);
      expect(result.paths).toEqual([]);
      expect(result.notice).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("home with legacy database/bundled.json and database/data emits notice pointing to COGNATE_POSTGRES_URL and manual pg0 -> sqlite export", async () => {
    const home = await mkdtemp(join(tmpdir(), "wb-t3-legacy-"));
    try {
      const dataDir = join(home, "database", "data");
      await mkdir(dataDir, { recursive: true });
      await writeFile(join(dataDir, "PG_VERSION"), "18\n");
      await writeFile(
        join(home, "database", "bundled.json"),
        JSON.stringify({ name: "cognate-workbench-abc123", dataDir, version: "18.1.0", initialized: true }),
      );

      const result = detectLegacyPg0(home);
      expect(result.detected).toBe(true);
      expect(result.instanceName).toBe("cognate-workbench-abc123");
      expect(result.dataDir).toBe(dataDir);
      expect(result.paths).toContain(join(home, "database", "bundled.json"));
      expect(result.paths).toContain(dataDir);
      expect(result.notice).toBeDefined();
      expect(result.notice).toContain("COGNATE_POSTGRES_URL");
      expect(result.notice).toMatch(/pg0\s*->\s*sqlite|manual/i);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("home with legacy pg0 directory or corrupt bundled.json still detects non-blocking", async () => {
    const home = await mkdtemp(join(tmpdir(), "wb-t3-legacy-corrupt-"));
    try {
      await mkdir(join(home, "database"), { recursive: true });
      await writeFile(join(home, "database", "bundled.json"), "{not-json");
      const result = detectLegacyPg0(home);
      expect(result.detected).toBe(true);
      expect(result.notice).toContain("COGNATE_POSTGRES_URL");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("T3 authorityGrants sqlite storeKind", () => {
  test("classifyCapabilityStore defaults to sqlite, preserves pg0 opt-in and external-postgres rules", () => {
    expect(classifyCapabilityStore({})).toBe("sqlite");
    expect(classifyCapabilityStore({ COGNATE_PG0_OPT_IN: "1" })).toBe("pg0");
    expect(classifyCapabilityStore({ COGNATE_POSTGRES_URL: "postgres://x" })).toBe("external-postgres");
    expect(classifyCapabilityStore({ COGNATE_POSTGRES_URL: "postgres://x", COGNATE_CAPABILITY_SINGLE_WRITER: "1" })).toBe("external-postgres-single-writer");
  });

  test("capability.runtime.enable accepts sqlite storeKind and records sqlite in event payload", async () => {
    type Handler = (raw: unknown, ctx: unknown) => Promise<Record<string, unknown>>;
    const handlers = new Map<string, Handler>();
    const commits: unknown[] = [];
    const store = {
      readStream: async () => [],
      commit: async (request: unknown) => {
        commits.push(request);
        return { kind: "committed", events: [] };
      },
    };
    authorityGrantsComponent({
      getStore: () => store as never,
      getIndex: () => ({ ready: Promise.resolve() }) as never,
      tenant: "local",
      isRemediationVerified: async () => true,
      storeKind: "sqlite",
    }).activate({
      provide: (c: { id: string }, h: Handler) => handlers.set(c.id, h),
      effects: { register() {} },
    } as never);

    const result = await handlers.get("capability.runtime.enable")!({}, { actor: { id: "operator", kind: "user" } });
    expect(result).toEqual({ enabled: true });
    expect(commits).toHaveLength(1);
    const req = commits[0] as { appends: { events: { type?: string; eventType?: string; payload: { storeKind: string } }[] }[] };
    expect(req.appends[0]?.events[0]?.payload.storeKind).toBe("sqlite");
  });
});

describe("T3 server boot on SQLite", () => {
  test("boots on workbench.sqlite without pg0, persists authority grants across restart, and handles concurrent reads/writes", async () => {
    delete process.env.COGNATE_POSTGRES_URL;
    delete process.env.COGNATE_PG0_OPT_IN;
    const home = await mkdtemp(join(tmpdir(), "wb-t3-server-sqlite-"));
    try {
      const appA = await startServer({
        port: 0,
        home,
        devAuth: true,
        executionPosture: "uncontained-local",
        enableScheduleEvaluation: false,
      });
      try {
        expect(existsSync(join(home, "workbench.sqlite"))).toBe(true);
        expect(existsSync(join(home, "database", "bundled.json"))).toBe(false);
        expect(appA.legacyPg0Notice).toBeUndefined();

        const clientA = createClient({
          service: createRemoteRuntimeService(connectTransport(appA.url), () => devToken(LOCAL_OPERATOR)),
          caller: LOCAL_OPERATOR,
        });
        try {
          const writes = Array.from({ length: 8 }, (_, idx) =>
            clientA.invoke("authority.grant.issue", {
              grantId: `grant-concurrent-${idx}`,
              principalId: `wb-agent:worker-${idx}`,
              permissions: ["skill.load", "capability.invoke"],
            }),
          );
          const reads = Array.from({ length: 8 }, () => clientA.invoke("authority.grant.list", {}));
          await Promise.all([...writes, ...reads]);

          const listed = (await clientA.invoke("authority.grant.list", {})) as {
            grants: { grantId: string; principalId: string }[];
          };
          for (let idx = 0; idx < 8; idx++) {
            expect(listed.grants.some((g) => g.grantId === `grant-concurrent-${idx}`)).toBe(true);
          }
        } finally {
          await clientA.close();
        }
      } finally {
        await appA.stop();
      }

      const appB = await startServer({
        port: 0,
        home,
        devAuth: true,
        executionPosture: "uncontained-local",
        enableScheduleEvaluation: false,
      });
      try {
        const clientB = createClient({
          service: createRemoteRuntimeService(connectTransport(appB.url), () => devToken(LOCAL_OPERATOR)),
          caller: LOCAL_OPERATOR,
        });
        try {
          const listedAfterRestart = (await clientB.invoke("authority.grant.list", {})) as {
            grants: { grantId: string; principalId: string }[];
          };
          expect(listedAfterRestart.grants.some((g) => g.grantId === "grant-concurrent-0")).toBe(true);
          expect(listedAfterRestart.grants.some((g) => g.grantId === "grant-concurrent-7")).toBe(true);
        } finally {
          await clientB.close();
        }
      } finally {
        await appB.stop();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);

  test("booting against a home with legacy pg0 data emits a non-blocking notice and still opens workbench.sqlite cleanly", async () => {
    delete process.env.COGNATE_POSTGRES_URL;
    delete process.env.COGNATE_PG0_OPT_IN;
    const home = await mkdtemp(join(tmpdir(), "wb-t3-server-legacy-"));
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
      origWarn(...args);
    };
    try {
      const legacyDataDir = join(home, "database", "data");
      await mkdir(legacyDataDir, { recursive: true });
      await writeFile(join(legacyDataDir, "PG_VERSION"), "18\n");
      await writeFile(
        join(home, "database", "bundled.json"),
        JSON.stringify({ name: "cognate-workbench-legacy", dataDir: legacyDataDir, version: "18.1.0", initialized: true }),
      );

      const startedAt = Date.now();
      const app = await startServer({
        port: 0,
        home,
        devAuth: true,
        executionPosture: "uncontained-local",
        enableScheduleEvaluation: false,
      });
      const bootMs = Date.now() - startedAt;
      try {
        expect(bootMs).toBeLessThan(60_000);
        expect(existsSync(join(home, "workbench.sqlite"))).toBe(true);
        expect(await readFile(join(legacyDataDir, "PG_VERSION"), "utf8")).toBe("18\n");
        expect(app.legacyPg0Notice).toBeDefined();
        expect(app.legacyPg0Notice).toContain("COGNATE_POSTGRES_URL");
        expect(app.legacyPg0Notice).toMatch(/pg0\s*->\s*sqlite|manual/i);
        expect(warnings.some((line) => line.includes("COGNATE_POSTGRES_URL") && /pg0/i.test(line))).toBe(true);
      } finally {
        await app.stop();
      }
    } finally {
      console.warn = origWarn;
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("T3 CLI doctor SQLite reporting", () => {
  test("doctor reports SQLite default mode cleanly without requiring pg0, and notes legacy pg0 if present", async () => {
    delete process.env.COGNATE_POSTGRES_URL;
    delete process.env.COGNATE_PG0_OPT_IN;
    const savedHome = process.env.COGNATE_WORKBENCH_HOME;
    const home = await mkdtemp(join(tmpdir(), "wb-t3-doctor-"));
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      process.env.COGNATE_WORKBENCH_HOME = home;
      await mkdir(join(home, "database", "data"), { recursive: true });
      await writeFile(join(home, "database", "data", "PG_VERSION"), "18\n");

      const code = await cliMain(["doctor"]);
      const output = logs.join("\n");
      expect(code).toBe(0);
      expect(output).toContain("SQLite");
      expect(output).toContain(join(home, "workbench.sqlite"));
      expect(output).toContain("legacy pg0");
      expect(output).toContain("COGNATE_POSTGRES_URL");
    } finally {
      console.log = origLog;
      if (savedHome === undefined) delete process.env.COGNATE_WORKBENCH_HOME;
      else process.env.COGNATE_WORKBENCH_HOME = savedHome;
      await rm(home, { recursive: true, force: true });
    }
  });
});
