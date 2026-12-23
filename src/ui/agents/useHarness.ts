// Reads for the external agent-harness CLIs: what is installed (`agent.harness.list`, detected on
// the server host, not in the browser) and which session is bound to which (`session-harness-bindings`).
import { useCallback, useEffect, useMemo, useState } from "react";
import { useCognate, useProjection } from "@godspeedai/cognate-react";
import type { HarnessInfo, HarnessListResult } from "../../agents/harness/detect.ts";
import type { SessionHarnessBindingRow } from "../../projections/sessionHarnessBindings.ts";

export type { HarnessInfo, SessionHarnessBindingRow };

export interface HarnessChoice {
  /** null = the native Cognate agent. */
  readonly harnessId: string | null;
  readonly permissionMode?: string;
  readonly model?: string;
}

export function useHarnessList(): {
  readonly harnesses: readonly HarnessInfo[] | undefined;
  readonly host: HarnessListResult["host"] | undefined;
  readonly refreshing: boolean;
  readonly error: string | undefined;
  readonly refresh: () => Promise<void>;
} {
  const client = useCognate();
  const [data, setData] = useState<HarnessListResult | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const load = useCallback(
    async (force: boolean) => {
      setRefreshing(true);
      try {
        setData((await client.invoke("agent.harness.list", (force ? { refresh: true } : {}) as never)) as unknown as HarnessListResult);
        setError(undefined);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setRefreshing(false);
      }
    },
    [client],
  );
  useEffect(() => {
    void load(false);
  }, [load]);
  const refresh = useCallback(() => load(true), [load]);
  return { harnesses: data?.harnesses, host: data?.host, refreshing, error, refresh };
}

export function useHarnessBindings(): ReadonlyMap<string, SessionHarnessBindingRow> {
  const rows = useProjection("session-harness-bindings");
  return useMemo(() => {
    const m = new Map<string, SessionHarnessBindingRow>();
    for (const r of rows ?? []) {
      const v = r.value as unknown as SessionHarnessBindingRow;
      if (v && typeof v.sessionId === "string") m.set(v.sessionId, v);
    }
    return m;
  }, [rows]);
}

/** One honest sentence about what a harness choice means. `warn` for full access. */
export function postureNotice(info: HarnessInfo | undefined, label: string, permissionMode: string | undefined): { readonly text: string; readonly warn: boolean } {
  if (info?.governed === "sandbox") return { text: "Works in a sandboxed copy. It can read your project files and installed dependencies, and can send them to your model provider; ignored files and files whose names suggest a secret are left out. SEA-Forge decides before its changes reach your files.", warn: false };
  if (info?.governed === "refused") return { text: `${label} is unavailable while SEA-Forge governance is on. Choose OpenCode or the native agent.`, warn: true };
  if (permissionMode === "full") {
    return { text: `Full access: ${label} can change files and run commands on this computer without asking you. Workbench containment, approvals and evidence checks don't apply.`, warn: true };
  }
  if (info && !info.supportsApprovals) {
    return { text: `Runs ${label} on this computer. It applies its own permission rules; Workbench containment and evidence checks don't apply.`, warn: false };
  }
  return { text: `Runs ${label} on this computer. Its tool calls ask you here for approval; Workbench containment and evidence checks don't apply.`, warn: false };
}

export function defaultModeFor(info: HarnessInfo): string | undefined {
  return info.permissionModes.find((m) => m.id === "ask")?.id ?? info.permissionModes[0]?.id;
}

/** The agent this page last sent a message to in a workspace, and in which session. */
export interface UsedAgent { readonly sessionId: string; readonly choice: HarnessChoice }

/** The agent and model of the workspace's most recent started session, for the next one. A mode that
 *  skips approvals is never carried over: it is chosen for one session at a time. */
export function lastAgentChoice(
  sessions: readonly { readonly id: string; readonly workspaceId: string; readonly updatedAt?: string; readonly lastStatus?: string }[],
  bindings: ReadonlyMap<string, SessionHarnessBindingRow>,
  workspaceId: string | undefined,
  harnesses: readonly HarnessInfo[] | undefined,
  used?: UsedAgent,
): HarnessChoice {
  // The server's lists follow a turn a moment later. Until they show it, what this page itself used last stands.
  const behind = used && (!sessions.some((s) => s.id === used.sessionId && s.lastStatus !== "draft") || (used.choice.harnessId !== null && !bindings.has(used.sessionId)));
  const last = sessions
    .filter((s) => s.workspaceId === workspaceId && s.lastStatus !== "draft")
    .reduce<{ readonly id: string; readonly updatedAt?: string } | undefined>((a, b) => (!a || (b.updatedAt ?? "") > (a.updatedAt ?? "") ? b : a), undefined);
  const row = behind ? used.choice : last ? bindings.get(last.id) : undefined;
  const harness = row?.harnessId ? harnesses?.find((h) => h.id === row.harnessId && h.installed) : undefined;
  if (!row?.harnessId || !harness) return { harnessId: null };
  const mode = row.permissionMode && row.permissionMode !== "full" && row.permissionMode !== "auto" ? row.permissionMode : defaultModeFor(harness);
  return { harnessId: row.harnessId, ...(mode ? { permissionMode: mode } : {}), ...(row.model ? { model: row.model } : {}) };
}
