// "Go to file" and "Search in files", in the command palette.
import { useCallback, useState } from "react";
import { CommandPalette, type PaletteItem, type PaletteSearch } from "../shell/CommandPalette.tsx";
import { FileIcon } from "../icons.tsx";

export function FileSearch({
  mode,
  invoke,
  workspaceId,
  onOpen,
  onClose,
}: {
  readonly mode: "name" | "content";
  readonly invoke: (capability: string, input: unknown) => Promise<unknown>;
  readonly workspaceId: string;
  readonly onOpen: (path: string, line?: number) => void;
  readonly onClose: () => void;
}) {
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  // The first search after opening rebuilds the file list.
  const [first] = useState(() => ({ done: false }));

  const search = useCallback<PaletteSearch["search"]>(
    async (query) => {
      if (mode === "name") {
        const refresh = !first.done;
        first.done = true;
        const result = (await invoke("workspace.files.search", { workspaceId, mode, query, refresh })) as { files: { path: string }[]; truncated: boolean };
        return {
          items: result.files.map(({ path }): PaletteItem => ({
            id: path, group: "Files", label: path.slice(path.lastIndexOf("/") + 1), detail: path, icon: <FileIcon />, run: () => onOpen(path),
          })),
          ...(result.truncated && query ? { note: "More files match. Type more to narrow them down." } : {}),
        };
      }
      if (!query) return { items: [], note: "Type the text to look for." };
      const result = (await invoke("workspace.files.search", { workspaceId, mode, query, regex, caseSensitive })) as {
        matches: { path: string; line: number; column: number; text: string }[];
        truncated: boolean;
      };
      return {
        items: result.matches.map((match): PaletteItem => ({
          id: `${match.path}:${match.line}`, group: "Matches", label: match.text.trim(), detail: `${match.path}:${match.line}`, run: () => onOpen(match.path, match.line),
        })),
        ...(result.truncated ? { note: `Showing the first ${result.matches.length} matches.` } : {}),
      };
    },
    [mode, invoke, workspaceId, regex, caseSensitive, onOpen, first],
  );

  return (
    <CommandPalette
      items={[]}
      onClose={onClose}
      remote={{
        title: mode === "name" ? "Go to file" : "Search in files",
        label: mode === "name" ? "File name" : "Text to search for",
        search,
        delayMs: mode === "name" ? 0 : 150,
        ...(mode === "content"
          ? {
              controls: (
                <div className="palette-options">
                  <label><input type="checkbox" checked={regex} onChange={(e) => setRegex(e.currentTarget.checked)} />Regular expression</label>
                  <label><input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.currentTarget.checked)} />Match case</label>
                </div>
              ),
            }
          : {}),
      }}
    />
  );
}
