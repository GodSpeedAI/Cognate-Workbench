// The text a model sees for a finished tool call. Shared by the live loop and by the history of later turns.
import type { Json } from "@godspeedai/cognate-events";
import type { SearchResult } from "../capabilities/searchTools.ts";
import type { ToolBashResult, ToolEditResult, ToolReadResult, ToolRunCodeResult } from "../capabilities/tools.ts";

function outputText(r: { readonly stdout: string; readonly stderr: string; readonly exitCode: number; readonly timedOut?: boolean }): string {
  const parts = [r.stdout, r.stderr].map((s) => s.trim()).filter(Boolean);
  const exit = `(exit code ${r.exitCode}${r.timedOut ? ", timed out" : ""})`;
  return [...(parts.length > 0 ? parts : ["(no output)"]), exit].join("\n");
}

export function formatToolResult(name: string, result: Json): string {
  if (name === "read") return (result as unknown as ToolReadResult).content;
  if (name === "grep" || name === "glob") return (result as unknown as SearchResult).text;
  if (name === "edit") {
    const r = result as unknown as ToolEditResult;
    if (r.replacements === 0) return `Created ${r.file_path}.`;
    return `Edited ${r.file_path} (${r.replacements} replacement${r.replacements === 1 ? "" : "s"}).`;
  }
  if (name === "bash" || name === "run_code") return outputText(result as unknown as ToolBashResult & ToolRunCodeResult);
  return JSON.stringify(result);
}
