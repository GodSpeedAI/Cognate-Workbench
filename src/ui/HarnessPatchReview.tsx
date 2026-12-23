// The files an agent changed in its sandboxed copy, for the person deciding whether they reach the workspace.
import { useEffect, useState } from "react";
import { useCognate } from "@godspeedai/cognate-react";

interface FileChange { readonly path: string; readonly op: "create" | "modify" | "delete"; readonly binary: boolean; readonly note?: string; readonly diff?: string }

const OPERATION = { create: "New", modify: "Changed", delete: "Deleted" } as const;

export function HarnessPatchReview({ sessionId }: { readonly sessionId: string }) {
  const client = useCognate();
  const [files, setFiles] = useState<readonly FileChange[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    client.invoke("harness.patch.show", { sessionId } as never)
      .then((result) => { if (live) setFiles((result as unknown as { patch: { files: FileChange[] } | null }).patch?.files ?? []); })
      .catch((err: unknown) => { if (live) setError(err instanceof Error ? err.message : String(err)); });
    return () => { live = false; };
  }, [client, sessionId]);
  if (error) return <p role="alert">The changes could not be loaded: {error}</p>;
  if (!files) return <p role="status">Loading the changes…</p>;
  return <ChangedFiles files={files} />;
}

export function ChangedFiles({ files }: { readonly files: readonly FileChange[] }) {
  return (
    <ul className="patch-files" aria-label="Changed files">
      {files.map((file) => (
        <li key={file.path}>
          <details open={files.length <= 5}>
            <summary><span className="patch-op">{OPERATION[file.op]}</span> <code>{file.path}</code>{file.note && <strong> {file.note}</strong>}</summary>
            {file.diff ? (
              <pre className="approval-subject" tabIndex={0} aria-label={`Changes to ${file.path}`}>
                {file.diff.split("\n").map((line, i) => <span key={i} className={line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-del" : undefined}>{`${line}\n`}</span>)}
              </pre>
            ) : <p className="settings-description">{file.binary ? "Binary file: no preview." : "No preview."}</p>}
          </details>
        </li>
      ))}
    </ul>
  );
}
