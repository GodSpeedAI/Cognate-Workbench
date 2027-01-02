// The one semantic world this Workbench speaks: DomainForge names it from the model that ships with it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Graph } from "@godspeedai/domainforge";
import { packaged, resourcePath } from "../resources.ts";

const MAX_MODEL = 4_000_000, READ_MS = 12_000;
const tell = async (answer: object): Promise<void> => { await Bun.write(Bun.stdout, `${JSON.stringify(answer)}\n`); };
/** Run by `readsAs` in a process of its own, which is this same program: every entry point has to answer it. Which world the text on standard input is. */
export async function tellWorld(): Promise<number> {
  try {
    const { name, file, text } = JSON.parse(await Bun.stdin.text()) as Record<"name" | "file" | "text", string>;
    await tell({ worldRef: Graph.worldRefFromIdentityJson(name, Graph.domainModelIdentityJson(file, JSON.stringify({ [file]: text }))) });
  } catch (e) { await tell({ refused: String((e as Error).message ?? e).slice(0, 300) }); }
  return 0;
}
/**
 * DomainForge reads the text here, and it has to be the very model that `ref` names. Says no with the reason. What was
 * made from the model is not compared with it. Some text ends the process that reads it, so that is never this one.
 */
export async function readsAs(ref: string, file: string, text: string): Promise<void> {
  const name = /^world:(.+)@sha256:[0-9a-f]{64}$/.exec(ref)?.[1];
  if (!name || !/^[\w.-]{1,100}\.sea$/.test(file) || text.length > MAX_MODEL) throw new Error("The model that came with this organization cannot be read here. Nothing was kept");
  const child = Bun.spawn([process.execPath, ...(packaged ? [] : [fileURLToPath(new URL("../cli.ts", import.meta.url))]), "model-world"], {
    stdin: new Blob([JSON.stringify({ name, file, text })]), stdout: "pipe", stderr: "ignore", timeout: READ_MS, killSignal: "SIGKILL", env: { PATH: process.env.PATH, HOME: process.env.HOME, BUN_ENABLE_CRASH_REPORTING: "0" }, // a crash is expected here, and is nobody else's business
  });
  const said = await new Response(child.stdout).text();
  await child.exited;
  let answer: { worldRef?: string; refused?: string } = {};
  try { answer = JSON.parse(said.trim().split("\n").at(-1)!) as typeof answer; } catch { /* It ended without an answer. */ }
  if (answer.refused !== undefined) throw new Error(`DomainForge does not accept the model that came with this organization: ${answer.refused}`);
  if (!answer.worldRef) throw new Error("DomainForge could not read the model that came with this organization. Nothing was kept");
  if (answer.worldRef !== ref) throw new Error("The model that came with this organization is another one than it names. Nothing was kept");
}

const ENTRY = "interaction-model.sea";
let known: string | undefined;
/** Worked out once, when it is first asked for: that takes most of a second. */
export function worldRef(): string {
  return (known ??= Graph.worldRefFromIdentityJson("cognate-workbench", Graph.domainModelIdentityJson(ENTRY, JSON.stringify({ [ENTRY]: readFileSync(resourcePath(".sea", "interaction", ENTRY), "utf8") }))));
}
