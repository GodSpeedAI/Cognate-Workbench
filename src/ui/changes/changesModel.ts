// Pure helpers for the Changes tab: the diff's rows, the "ask for a change" message and the
// "Reviewed" marks. No React, no client.
import type { DiffRow } from "../../reviewPatch.ts";

export type PatchRow = DiffRow | { readonly kind: "hunk"; readonly text: string };

/** A unified diff's hunks as gutter'd rows, in the shape the review diff draws. */
export function patchRows(patch: string): readonly PatchRow[] {
  const rows: PatchRow[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      rows.push({ kind: "hunk", text: line });
    } else if (line.startsWith("diff ")) inHunk = false;
    else if (!inHunk || line.startsWith("\\")) continue;
    else if (line.startsWith("+")) rows.push({ kind: "add", newNo: newNo++, text: line.slice(1) });
    else if (line.startsWith("-")) rows.push({ kind: "del", oldNo: oldNo++, text: line.slice(1) });
    else rows.push({ kind: "ctx", oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
  }
  return rows;
}

const MAX_QUOTED = 20;

/** The message a person sends to ask for a change to a file, or to some of its lines. */
export function changeRequest(path: string, selected: readonly DiffRow[], comment: string): string {
  if (selected.length === 0) return `In \`${path}\`:\n${comment.trim()}`;
  const kept = selected.filter(row => row.newNo !== undefined);
  const numbers = (kept.length ? kept.map(row => row.newNo!) : selected.map(row => row.oldNo!));
  const first = numbers.reduce((a, b) => Math.min(a, b));
  const last = numbers.reduce((a, b) => Math.max(a, b));
  const where = `${kept.length ? "" : "removed "}${first === last ? `line ${first}` : `lines ${first}-${last}`}`;
  const quoted = selected.slice(0, MAX_QUOTED).map(row => `${row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}${row.text}`);
  if (selected.length > MAX_QUOTED) quoted.push("…");
  return `In \`${path}\` (${where}):\n\`\`\`diff\n${quoted.join("\n")}\n\`\`\`\n${comment.trim()}`;
}

const SECRET_NAMES = [/^\.env(\..*)?$/, /\.(pem|key|p12|pfx)$/, /^id_(rsa|ed25519)/, /^credentials.*\.json$/];

/** Whether a new file's name suggests it holds a secret, so that committing it takes a tick. */
export function maySecret(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return !/\.(example|sample|template)$/.test(name) && SECRET_NAMES.some(pattern => pattern.test(name));
}

/** The changed file an agent's edit refers to: its path may be absolute or "./"-prefixed. */
export function matchPath(editPath: string, directory: string, paths: readonly string[]): string | undefined {
  const relative = editPath.startsWith(`${directory}/`) ? editPath.slice(directory.length + 1) : editPath.replace(/^\.\//, "");
  return paths.find(path => path === relative);
}

/** A capability's refusal as its own words. */
export function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const json = text.indexOf("{");
  if (json >= 0) {
    try {
      const parsed = JSON.parse(text.slice(json)) as { readonly message?: unknown };
      if (typeof parsed.message === "string") return parsed.message;
    } catch { /* not the service's envelope */ }
  }
  return text;
}

const key = (scope: string) => `cognate.reviewed:${scope}`;
const programsKey = (scope: string) => `cognate.git-programs:${scope}`;

/** The repository's own programs the person agreed to run, by the id the server gave them. */
export function readPrograms(scope: string): string | undefined {
  try { return window.localStorage.getItem(programsKey(scope)) ?? undefined; } catch { return undefined; }
}
export function writePrograms(scope: string, id: string): void {
  try { window.localStorage.setItem(programsKey(scope), id); } catch { /* asked again after a reload */ }
}

/** path -> fingerprint of the content the person marked as reviewed. */
export function readReviewed(scope: string): Readonly<Record<string, string>> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key(scope)) ?? "{}") as unknown;
    return typeof parsed === "object" && parsed !== null ? parsed as Record<string, string> : {};
  } catch {
    return {};
  }
}

export function writeReviewed(scope: string, marks: Readonly<Record<string, string>>): void {
  try {
    window.localStorage.setItem(key(scope), JSON.stringify(marks));
  } catch { /* storage refused: the marks last as long as the page */ }
}
