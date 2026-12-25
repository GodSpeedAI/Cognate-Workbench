// Installs the checkers the Assurance view uses: the pinned releases in `assurance/tools.json`, each compared with its hash.
// Run once: `bun scripts/assurance-tools.ts`. COGNATE_ASSURANCE_TOOLS names another folder.
import { join } from "node:path";
import { toolbox } from "../src/assurance/tools.ts";

const tools = toolbox({ dir: process.env.COGNATE_ASSURANCE_TOOLS ?? join(process.env.HOME ?? "", ".cache", "godspeed", "assurance") });
const failed = (await Promise.all((await tools.list()).map(async (t) => {
  if (t.state === "ready") return console.log(`${t.title} ${t.version} is here`);
  try { await tools.install(t.id); console.log(`${t.title} ${t.version} installed`); } catch (error) { console.error(`${t.title}: ${error instanceof Error ? error.message : error}`); return true; }
}))).some(Boolean);
if (failed) process.exit(1);
