// Seed via Workbench's own workspace and session operations, never by writing projection rows.
import { bootApp, inv, LOCAL_OPERATOR, waitUntil } from "../test/wb-helpers.ts";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";

const root = resolve(process.argv[2] ?? "");
const home = join(root, "workbench");
if (
  !root.endsWith("/cw-preview") ||
  !existsSync(join(home, "workbench.sqlite")) ||
  process.env.COGNATE_POSTGRES_URL ||
  process.env.COGNATE_PG0_OPT_IN === "1"
)
  throw Error("Use an existing SQLite cw-preview home");
const { seedBooks } = await import(resolve("../cognate/packages/ui-astryx/scripts/seed-notebooks.ts"));
const { app, client } = await bootApp(home);
try {
  const folder = join(root, "home/sample");
  const { workspaceId } = (await inv(client, "workspace.select", { path: folder })) as { workspaceId: string };
  const scope = "workbench:" + workspaceId;
  await seedBooks(
    app.runtime.store,
    { tenant: LOCAL_OPERATOR.tenant, operator: LOCAL_OPERATOR.actor.id, scope },
    folder,
    resolve("../Horizon/.agents/reports/composition/native-atlas.json"),
  );
  const rows = async () => (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "sessions" })).rows;
  for (const [i, title] of [
    "Harbour Walk · review the findings",
    "Plan the step-free route",
    "Compare the signs at dusk",
  ].entries()) {
    const id = scope + ":harbour-" + i;
    if (await app.runtime.store.getRecord("preview-sessions", id)) continue;
    const { sessionId } = (await inv(client, "session.create", { workspaceId, requestId: "harbour-preview-" + i })) as {
      sessionId: string;
    };
    await waitUntil("preview session", async () =>
      (await rows()).find((r) => r.key === sessionId || r.key.endsWith("/" + sessionId)),
    );
    await inv(client, "session.rename", { sessionId, title });
    await app.runtime.store.commit({
      appends: [],
      records: [{ collection: "preview-sessions", id, expectedVersion: 0, value: { sessionId } }],
    });
  }
  for (const title of ["Test the Cedar Lane sign", "Check glare from the shelter", "Walk the route after sunset"]) {
    const tasks = await app.runtime.store.getRecord("preview-tasks", scope + title);
    if (tasks) continue;
    const { taskId } = (await inv(client, "task.create", { workspaceId, title })) as { taskId: string };
    await app.runtime.store.commit({
      appends: [],
      records: [{ collection: "preview-tasks", id: scope + title, expectedVersion: 0, value: { taskId } }],
    });
  }
  console.log("Workspace, sessions, notebooks and tasks ready");
} finally {
  await app.stop();
}
