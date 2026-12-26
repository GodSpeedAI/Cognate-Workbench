// The part of an `agent.harness` turn that exists only under governance: show what the sandbox changed,
// ask SEA-Forge (by invoking the apply capability), and report what happened in plain words.
import { rule } from "./rules.ts";
import type { Json } from "@godspeedai/cognate-events";
import { ContinuationClosedError, InvocationFailedError, type RunContext } from "@godspeedai/cognate-runtime-api";
import type { ApplyResult } from "./harness/governed/host.ts";
import { linkRefusal } from "./harness/governed/patch.ts";
import type { HarnessEvent } from "./harness/types.ts";

type PatchEvent = Extract<HarnessEvent, { kind: "patch" }>;
const SHOWN = 50;

export async function settlePatch(ctx: RunContext, turn: { readonly sessionId: string; readonly workspaceId: string; readonly agent: string }, patch: PatchEvent): Promise<string> {
  const { sessionId, workspaceId } = turn;
  const leftOut = patch.leftOut.length ? `\n\nNot applied: ${patch.leftOut.slice(0, 10).map((l) => `${l.path} (${l.reason})`).join("; ")}.` : "";
  if (patch.files.length === 0) return leftOut;
  const rows = patch.files.slice(0, SHOWN).map((file, i) => ({ id: `patch:${patch.patchId}:${i}`, file }));
  for (const { id, file } of rows) await ctx.emit("tool.call.started", { sessionId, toolCallId: id, tool: "edit", args: { file_path: file.path, harnessTool: "sandbox change" } } as unknown as Json);
  const failed = async (error: string): Promise<void> => {
    for (const { id } of rows) await ctx.emit("tool.call.failed", { sessionId, toolCallId: id, tool: "edit", error } as unknown as Json);
  };
  // Nothing to approve: a set with a new or retargeted link is never applied.
  if (patch.links?.length) {
    const why = linkRefusal(turn.agent, patch.links);
    await failed(`Not applied: ${why}`);
    return `\n\nNot applied. ${why}${leftOut}`;
  }
  const refuse = async (reason: string): Promise<void> => {
    await ctx.invoke("harness.turn.advance", { op: "patch-refused", sessionId, workspaceId, patchId: patch.patchId, reason } as unknown as Json);
    await failed(`Not applied: ${reason}`);
  };
  // What was tried in the sandbox reached no file of the person. Here it would, so here the rules are asked.
  const args = { file_path: patch.files.map((f) => f.path).join("\n") }, step = { call: { id: rows[0]!.id, name: "edit" }, args, workspaceId, sessionId };
  const ruled = await rule(ctx, "asked", step);
  if (ruled.outcome === "refuse") {
    await refuse(ruled.words);
    return `\n\nA rule in force does not allow these changes: ${ruled.words} Your files are unchanged.${leftOut}`;
  }
  if (ruled.outcome === "ask") {
    const about = { toolCallId: rows[0]!.id, tool: "edit", permission: "workspace-write", justification: `${ruled.words} ${patch.files.length === 1 ? "One file" : `${patch.files.length} files`} would change.` };
    await ctx.emit("tool.approval.requested", { sessionId, ...about, args } as unknown as Json);
    let answer: { readonly approved: boolean };
    try {
      answer = (await ctx.waitFor(`approve:patch:${patch.patchId}`, { type: "tool-approval", condition: { kind: "human_approval" }, payload: { ...about, args } as unknown as Json })) as unknown as { readonly approved: boolean };
    } catch (error) {
      // A question that was taken back or ran out was not answered with yes.
      if (!(error instanceof ContinuationClosedError)) throw error;
      await refuse("Nobody said yes to it.");
      return `\n\nThese changes were not applied, because nobody said yes to them. Your files are unchanged.${leftOut}`;
    }
    await ctx.emit("tool.approval.decided", { sessionId, toolCallId: about.toolCallId, approved: answer.approved } as unknown as Json);
    const after = answer.approved ? await rule(ctx, "answered", { ...step, approved: true }) : undefined;
    if (!answer.approved || after?.outcome === "refuse") {
      await refuse(after?.words ?? "You said no.");
      return `\n\nThese changes were not applied. ${after?.words ?? "You said no."} Your files are unchanged.${leftOut}`;
    }
  }
  let result: ApplyResult;
  try {
    result = (await ctx.invoke(
      "harness.patch.apply",
      { sessionId, workspaceId, patchId: patch.patchId, patchDigest: patch.patchDigest, baseDigest: patch.baseDigest } as unknown as Json,
      { authorityClaims: { patch_digest: patch.patchDigest, base_digest: patch.baseDigest, workspace_id: workspaceId } },
    )) as unknown as ApplyResult;
  } catch (error) {
    // A rejected or expired approval closes the wait; a denial fails the call. Both mean "not applied".
    if (!(error instanceof InvocationFailedError) && !(error instanceof ContinuationClosedError)) throw error;
    const failure = (error as unknown as { failure?: { kind?: string; message?: string; decision?: { reason?: string } } }).failure;
    const reason = error instanceof ContinuationClosedError ? "the approval was rejected or expired" : (failure?.decision?.reason ?? failure?.message ?? failure?.kind ?? "not allowed");
    await refuse(reason);
    return `\n\nSEA-Forge did not allow these changes (${reason}). Your files are unchanged.${leftOut}`;
  }
  if (result.outcome === "applied" || (result.outcome === "interrupted" && result.state === "applied")) {
    for (const { id, file } of rows) {
      const lines = file.diff ? diffOnly(file.diff) : [];
      await ctx.emit("tool.call.completed", { sessionId, toolCallId: id, tool: "edit", result: { file_path: file.path, replacements: 1, diffLines: lines, additions: lines.filter((l) => l.startsWith("+")).length, deletions: lines.filter((l) => l.startsWith("-")).length, summary: [file.op === "delete" ? "deleted" : file.binary ? "binary file" : file.op === "create" ? "created" : "changed", file.note].filter(Boolean).join(", ") } } as unknown as Json);
    }
    const modes = patch.files.flatMap((f) => f.note ? [`\`${f.path}\` ${f.note}`] : []);
    return `\n\nApplied ${patch.total} change${patch.total === 1 ? "" : "s"} to your files.${modes.length ? ` ${modes.slice(0, 10).join("; ")}.` : ""}${earlier(result)}${leftOut}`;
  }
  const text = result.outcome === "conflict"
    ? `${result.applied ? "Only partly applied" : "Not applied"}: ${result.detail ?? "your files changed since the agent saw them"}. Nothing was overwritten.`
    : result.outcome === "refused"
      ? `Not applied: ${result.detail ?? "refused"}.`
      : `Workbench stopped while applying these changes. The files show them ${result.state ?? "partly applied"}; they will not be applied again. Check the files listed.${result.detail ? ` (${result.detail})` : ""}`;
  await failed(text);
  return `\n\n${text}${earlier(result)}${leftOut}`;
}

/** That the earlier versions are kept, and where to see and remove them. */
function earlier(result: ApplyResult): string {
  if (!result.recovery?.length) return "";
  return " Earlier versions are kept; see [Settings, Agents](#earlier-versions).";
}

function diffOnly(diff: string): string[] {
  return diff.split("\n").filter((l) => !/^(--- |\+\+\+ |@@)/.test(l)).map((l) => (/^[+\- ]/.test(l) ? l : ` ${l}`));
}
