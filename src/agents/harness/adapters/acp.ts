// ACP (Agent Client Protocol v1) adapter: JSON-RPC over stdio, used by OpenCode, Kimi, Copilot CLI,
// Grok, Cline, Kilo, Devin, Command Code and (probe-gated) Gemini / Qwen.
//
// Flow: initialize(1) -> session/new | session/resume | session/load (2) -> [session/set_config_option or legacy session/set_model (5)]
// -> session/prompt (3). `session/update` notifications carry text chunks and tool calls;
// `session/request_permission` is a request from the agent answered with the id of one of the
// offered options (`allow_once` / `reject_once` kinds). Stop = a `session/cancel` notification.
// ACP has no portable approval *mode*, so plan mode is enforced here by declining state-changing
// requests (read/search/fetch/think are allowed); any harness that never asks for permission is
// governed only by its own configuration, which the posture label states.
import { describeProposal, systemName, type ProposedChange } from "../proposal.ts";
import { BaseDriver, rec, str } from "./base.ts";
import { boundedArgs, categoryOf, clip, contentText, simpleDiff, TOOL_INPUT_LIMIT, TOOL_OUTPUT_LIMIT, type HarnessDriver } from "../types.ts";

const READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think"]);

function permissionFor(kind: string): string {
  if (kind === "edit" || kind === "delete" || kind === "move") return "workspace-write";
  if (kind === "execute") return "shell";
  return "tool";
}

function acpArgs(update: Record<string, unknown>): Record<string, unknown> {
  const raw = boundedArgs(update.rawInput ?? {});
  const location = Array.isArray(update.locations) ? str(rec(update.locations[0]).path) : "";
  const kind = str(update.kind);
  const isFile = kind === "read" || kind === "edit" || kind === "delete" || kind === "move";
  return boundedArgs({ ...raw, ...(isFile && location && !raw.path && !raw.file_path ? { file_path: location } : {}), ...(kind ? { kind } : {}) });
}

/** Whether these arguments say what the call will do. Agents open a call with a placeholder
 *  (`{}` or only a working directory) and send the real arguments in a later update. */
function argsSettled(kind: string, args: Record<string, unknown>): boolean {
  if (kind === "execute") return str(args.command) !== "" || str(args.cmd) !== "" || str(args.value) !== "";
  return Object.keys(args).some((k) => k !== "kind" && k !== "cwd");
}

const changesOf = (content: unknown): ProposedChange[] =>
  (Array.isArray(content) ? content.map(rec) : []).filter((c) => c.type === "diff").map((c) => ({ path: str(c.path), oldText: str(c.oldText), newText: str(c.newText) }));

/** The changes a finished call reports, in the agent's own words. */
function diffOf(content: unknown): { diff: string; count: number } {
  const changes = changesOf(content);
  return { diff: clip(changes.map((c) => simpleDiff(c.path, c.oldText, c.newText)).join("\n"), TOOL_OUTPUT_LIMIT), count: changes.length };
}

const pathsOf = (locations: unknown): string[] => (Array.isArray(locations) ? locations.map((l) => str(rec(l).path)).filter(Boolean) : []);
const PATH_ARGS = ["file_path", "path", "filePath"] as const;
/** More diffs and locations than a person can be shown to approve. */
const MAX_NAMED_FILES = 200;

/** Where a call's arguments, its locations and its diffs have each said it acts, over all its frames. */
type Source = "argued" | "placed" | "changed";

interface Tool {
  readonly named: Record<Source, Set<string>>;
  name: string;
  kind: string;
  args: Record<string, unknown>;
  locations: readonly string[];
  started: boolean;
  done: boolean;
  exitCode?: number | undefined;
  content?: string;
  diff?: string;
}

/** The exit code, when the agent reports one. Never inferred from a "completed" status. */
function exitCodeOf(update: Record<string, unknown>): number | undefined {
  const raw = rec(update.rawOutput);
  const code = raw.exitCode ?? raw.exit_code ?? rec(raw.metadata).exit ?? rec(raw.metadata).exitCode;
  return typeof code === "number" ? code : undefined;
}

export class AcpDriver extends BaseDriver implements HarnessDriver {
  private sessionId = "";
  private live = false;
  private readonly tools = new Map<string, Tool>();
  private readonly pending = new Map<string, Record<string, unknown>>();
  /** The open approval of a tool call, so that what it says afterwards can still withdraw it. */
  private readonly asked = new Map<string, string>();
  /** Set while a frame is being answered; later frames wait behind it, in the order they came. */
  private waiting: Promise<void> | undefined;

  begin(): void {
    this.io.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "cognate-workbench", version: "1" } } });
  }

  interrupt(): void {
    if (this.sessionId) this.io.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
  }

  respond(requestId: string, approved: boolean): void {
    const request = this.pending.get(requestId);
    if (!request) return;
    this.pending.delete(requestId);
    const options = Array.isArray(rec(request.params).options) ? (rec(request.params).options as unknown[]).map(rec) : [];
    const wanted = approved ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
    const picked = wanted.map((kind) => options.find((o) => o.kind === kind)).find(Boolean);
    this.io.write({ jsonrpc: "2.0", id: request.id, result: { outcome: picked ? { outcome: "selected", optionId: picked.optionId } : { outcome: "cancelled" } } });
  }

  private modelOption?: string;

  private prompt(): void {
    this.live = true;
    this.io.write({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: this.sessionId, prompt: [{ type: "text", text: this.config.message }] } });
  }

  /** Returns a promise only when this frame, or one before it, has to read a file first. */
  onFrame(frame: Record<string, unknown>): void | Promise<void> {
    if (!this.waiting) {
      const answering = this.handle(frame);
      return answering && this.hold(answering);
    }
    return this.hold(this.waiting.then(() => this.handle(frame)));
  }

  private hold(work: Promise<void>): Promise<void> {
    const held: Promise<void> = work
      .catch((error) => this.io.fail(`adapter error: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { if (this.waiting === held) this.waiting = undefined; });
    return (this.waiting = held);
  }

  private handle(frame: Record<string, unknown>): void | Promise<void> {
    const method = str(frame.method);
    if (!method && frame.error) {
      const error = rec(frame.error);
      const detail = str(error.message) || "request failed";
      if (error.code === -32000) this.io.fail(`${this.config.entry.label} requires authentication (${detail})`);
      else this.io.fail(`${this.config.entry.label}: ACP ${({ 1: "initialize", 2: "session setup", 3: "prompt", 5: "model selection" } as Record<number, string>)[Number(frame.id)] ?? "request"} failed: ${detail}`);
      return;
    }
    if (!method && frame.id !== undefined && frame.result !== undefined) {
      this.onResult(Number(frame.id), rec(frame.result));
      return;
    }
    if (!method) return;
    if (method === "session/request_permission" && frame.id !== undefined) {
      return this.permission(frame);
    }
    if (method === "session/update") {
      const params = rec(frame.params);
      if (str(params.sessionId) && this.sessionId && str(params.sessionId) !== this.sessionId) return;
      return this.live ? this.update(rec(params.update)) : undefined;
    }
    if (frame.id !== undefined) this.io.write({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Client capability not supported" } });
  }

  private onResult(id: number, result: Record<string, unknown>): void {
    if (id === 1) {
      if (result.protocolVersion !== 1) { this.io.fail(`${this.config.entry.label} does not support ACP protocol v1.`); return; }
      const caps = rec(result.agentCapabilities);
      const params: Record<string, unknown> = { cwd: this.config.cwd, mcpServers: [] };
      let method = "session/new";
      if (this.config.resumeId) {
        params.sessionId = this.config.resumeId;
        if (rec(caps.sessionCapabilities).resume !== undefined) method = "session/resume";
        else if (caps.loadSession === true) method = "session/load";
        else { this.io.fail(`${this.config.entry.label} cannot resume saved sessions. Start a new session.`); return; }
        this.sessionId = this.config.resumeId;
      }
      this.io.write({ jsonrpc: "2.0", id: 2, method, params });
    } else if (id === 2) {
      const returned = str(result.sessionId);
      if (returned && returned.length <= 256) this.sessionId = returned;
      if (!this.sessionId) { this.io.fail("ACP did not return a session id"); return; }
      this.io.push({ kind: "session", id: this.sessionId });
      const model = this.config.model;
      if (model && model !== "default" && this.config.entry.modelMechanism === "protocol") {
        const option = Array.isArray(result.configOptions)
          ? result.configOptions.map(rec).find(o => o.category === "model" || o.id === "model")
          : undefined;
        if (option && str(option.id)) {
          this.modelOption = str(option.id);
          this.io.write({ jsonrpc: "2.0", id: 5, method: "session/set_config_option",
            params: { sessionId: this.sessionId, configId: this.modelOption, value: model } });
          return;
        }
        this.io.write({ jsonrpc: "2.0", id: 5, method: "session/set_model", params: { sessionId: this.sessionId, modelId: model } });
      } else this.prompt();
    } else if (id === 5) {
      if (this.modelOption && !(Array.isArray(result.configOptions) &&
          result.configOptions.map(rec).some(o => o.id === this.modelOption && o.currentValue === this.config.model))) {
        this.io.fail("The agent did not confirm the chosen model. No message was sent.");
        return;
      }
      this.prompt();
    } else if (id === 3) {
      const stop = str(result.stopReason) || "end_turn";
      this.io.finish(stop === "cancelled" ? "cancelled" : stop);
    }
  }

  private permission(frame: Record<string, unknown>): void | Promise<void> {
    const params = rec(frame.params);
    const reply = (kind: string): void => {
      const options = Array.isArray(params.options) ? (params.options as unknown[]).map(rec) : [];
      const picked = options.find((o) => o.kind === kind);
      this.io.write({ jsonrpc: "2.0", id: frame.id, result: { outcome: picked ? { outcome: "selected", optionId: picked.optionId } : { outcome: "cancelled" } } });
    };
    if (str(params.sessionId) && str(params.sessionId) !== this.sessionId) {
      this.io.write({ jsonrpc: "2.0", id: frame.id, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    const options = Array.isArray(params.options) ? (params.options as unknown[]).map(rec) : [];
    const isQuestion = options.filter((o) => o.kind === "allow_once").length > 1 || options.some((o) => /^q\d+_opt_/.test(str(o.optionId)));
    if (isQuestion) {
      this.io.push({ kind: "status", text: "The agent asked a structured question. Answer in chat when the turn finishes." });
      this.io.write({ jsonrpc: "2.0", id: frame.id, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    const call = rec(params.toolCall);
    const kind = str(call.kind);
    const title = str(call.title) || kind || "tool";
    // Inside the sandbox nothing needs asking. Answered here, before any path the agent names is looked at.
    if (this.config.contained) {
      this.io.push({ kind: "status", text: `Allowed inside the sandbox: ${title.slice(0, 200)}` });
      reply(options.some((o) => o.kind === "allow_once") ? "allow_once" : "allow_always");
      return;
    }
    if (this.config.mode === "plan") {
      if (READ_ONLY_KINDS.has(kind)) { reply("allow_once"); return; }
      this.io.push({ kind: "status", text: `Plan mode declined: ${title}` });
      reply("reject_once");
      return;
    }
    const requestId = String(frame.id);
    const toolCallId = str(call.toolCallId) || requestId;
    const known = this.track(toolCallId, call);
    const changes = changesOf(call.content);
    // Counted before anything is compared, because the agent decides how many there are.
    const argued = [...known.named.argued];
    const located = [...known.named.placed];
    const decline = (why: string) => {
      this.io.push({ kind: "status", text: `Declined: ${title} ${why}` });
      reply("reject_once");
    };
    const count = Math.max(changes.length + located.length, known.named.changed.size + located.length + argued.length);
    if (count > MAX_NAMED_FILES) return decline(`names ${count} files, more than can be shown for approval.`);
    const offer = () => this.offer(frame, toolCallId, known, changes, decline);
    // A call that names no file (a command, say) is asked about at once.
    if (!argued.length && !located.length && !changes.length) return offer();
    return this.disagreement(known).then((why) => (why === undefined ? offer() : decline(why)));
  }

  /** Why the call's frames do not name one set of files. The diffs say what changes (without any, the
   *  locations do); locations have to name the same files and the arguments none besides. */
  private async disagreement(known: Tool): Promise<string | undefined> {
    const resolved = async (names: ReadonlySet<string>): Promise<Map<string, string> | string> => {
      const out = new Map<string, string>();
      for (const name of names) {
        const real = await systemName(this.config.cwd, name);
        if (real === undefined) return name;
        out.set(real, name);
      }
      return out;
    };
    const [argued, placed, changed] = [await resolved(known.named.argued), await resolved(known.named.placed), await resolved(known.named.changed)];
    for (const found of [argued, placed, changed]) {
      if (typeof found === "string") return `names ${clip(found, 200)}, and which file that means cannot be told for certain.`;
    }
    const [a, p, c] = [argued, placed, changed] as Map<string, string>[];
    const target = c!.size ? c! : p!;
    if (!target.size) return undefined;
    const odd = [...(c!.size ? [...p!, ...a!] : a!)].find(([real]) => !target.has(real)) ?? (p!.size ? [...target].find(([real]) => !p!.has(real)) : undefined);
    return odd && `names different files in its arguments, locations and changes (one of them is ${clip(odd[1], 200)}), so there is no one set of files to approve.`;
  }

  private offer(frame: Record<string, unknown>, toolCallId: string, known: Tool, changes: ProposedChange[], decline: (why: string) => void): void | Promise<void> {
    const requestId = String(frame.id);
    const argued = [...known.named.argued];
    const located = [...known.named.placed];
    this.announce(toolCallId, known);
    const ask = (args: Record<string, unknown>, justification: string, diff: string): void => {
      this.pending.set(requestId, frame);
      this.asked.set(toolCallId, requestId);
      this.io.push({
        kind: "approval",
        requestId,
        toolCallId,
        tool: known.name,
        args,
        permission: permissionFor(known.kind),
        justification,
        ...(diff ? { diff } : {}),
        ...(categoryOf(known.name, known.kind) ? { category: categoryOf(known.name, known.kind)! } : {}),
      });
    };
    if (!changes.length && !["edit", "delete", "move"].includes(known.kind)) return ask(known.args, "", "");
    const named = argued[0];
    const whole = !changes.length && known.kind === "edit" && known.content !== undefined && named ? { path: named, content: known.content } : undefined;
    const locations = [...located, ...(changes.length ? [] : argued)];
    return describeProposal({ cwd: this.config.cwd, named: locations, changes, ...(whole ? { whole } : {}) }).then(({ files, diff, notes, full }) => {
      if (full !== undefined) known.diff = full;
      let args = known.args;
      // With diffs, the paths shown are theirs, in their words and no others'.
      if (files.length > 1 || (files.length === 1 && (changes.length > 0 || !named))) {
        const rest = Object.fromEntries(Object.entries(args).filter(([key]) => !(PATH_ARGS as readonly string[]).includes(key)));
        args = files.length > 1 ? { ...rest, files: files.join("\n") } : { ...rest, file_path: files[0] };
      }
      // A list that cannot be shown whole cannot be approved.
      if (files.join("\n").length > TOOL_INPUT_LIMIT) {
        return decline(`names ${files.length} files, more than can be shown for approval.`);
      }
      ask(args, notes.join(" "), diff);
    });
  }

  private update(update: Record<string, unknown>): void | Promise<void> {
    const type = str(update.sessionUpdate);
    if (type === "agent_message_chunk") {
      const content = rec(update.content);
      if (content.type === "text" || content.type === undefined) this.text(str(content.text));
      return;
    }
    if (type === "usage_update") {
      if (typeof update.used === "number" && typeof update.size === "number" && update.size > 0) this.io.push({ kind: "context", used: update.used, size: update.size });
      return;
    }
    if (type !== "tool_call" && type !== "tool_call_update") return;
    const id = str(update.toolCallId);
    if (!id) return;
    const before = this.namedCount(id);
    const known = this.track(id, update);
    const open = this.asked.get(id);
    if (open === undefined || !this.pending.has(open) || this.namedCount(id) === before) return this.report(id, known, update);
    // A call still waiting for its answer may not come to name anything else.
    return this.disagreement(known).then((why) => {
      if (why !== undefined) {
        this.io.push({ kind: "status", text: `Declined: ${known.name} ${why}` });
        this.respond(open, false);
      }
      this.report(id, known, update);
    });
  }

  /** How many names the call has been given so far. */
  private namedCount(id: string): number {
    const named = this.tools.get(id)?.named;
    return named ? named.argued.size + named.placed.size + named.changed.size : 0;
  }

  private report(id: string, known: Tool, update: Record<string, unknown>): void {
    const status = str(update.status);
    const ended = status === "completed" || status === "failed";
    if (ended || argsSettled(known.kind, known.args)) this.announce(id, known);
    if (known.done || !ended) return;
    known.done = true;
    const items = Array.isArray(update.content) ? (update.content as unknown[]).map(rec) : [];
    const reported = diffOf(update.content);
    const change = reported.count || !known.diff ? reported : { diff: known.diff, count: 1 };
    const text = clip(items.filter((c) => c.type !== "diff").map((c) => contentText(c.content ?? c)).filter(Boolean).join("\n") || (change.count ? `${change.count} file change${change.count === 1 ? "" : "s"}` : ""), TOOL_OUTPUT_LIMIT);
    const { exitCode } = known;
    if (status === "failed") this.io.push({ kind: "tool.failed", id, name: known.name, error: text || "tool failed" });
    else this.io.push({ kind: "tool.completed", id, name: known.name, result: text, ...(change.count ? { diff: change.diff } : {}), ...(exitCode !== undefined ? { exitCode } : {}) });
  }

  /** Merge what this frame says about a call into what is already known. */
  private track(id: string, update: Record<string, unknown>): Tool {
    const known = this.tools.get(id) ?? { named: { argued: new Set<string>(), placed: new Set<string>(), changed: new Set<string>() }, name: "", kind: "", args: {}, locations: [], started: false, done: false };
    this.tools.set(id, known);
    // Kept as each frame says it, so that nothing inferred or said later replaces a name. Past the bound
    // one more is enough to show that there are too many.
    const keep = (to: Set<string>, names: readonly string[]) => {
      for (const name of names) if (name && to.size <= MAX_NAMED_FILES) to.add(name);
    };
    keep(known.named.argued, PATH_ARGS.map((key) => str(rec(update.rawInput)[key])));
    keep(known.named.placed, pathsOf(update.locations));
    keep(known.named.changed, changesOf(update.content).map((c) => c.path));
    known.kind = str(update.kind) || known.kind;
    if (!known.started) known.name = str(update.title) || known.name || known.kind || "tool";
    known.args = { ...known.args, ...acpArgs({ ...update, kind: known.kind }) };
    known.exitCode = exitCodeOf(update) ?? known.exitCode;
    const { content } = rec(update.rawInput);
    if (typeof content === "string") known.content = content;
    const locations = pathsOf(update.locations);
    if (locations.length) known.locations = locations;
    return known;
  }

  /** Report the call once, when its arguments are known or it can no longer change. */
  private announce(id: string, known: { name: string; kind: string; args: Record<string, unknown>; started: boolean }): void {
    if (known.started) return;
    known.started = true;
    this.markBoundary();
    const category = categoryOf(known.name, known.kind);
    this.io.push({ kind: "tool.started", id, name: known.name, args: known.args, ...(category ? { category } : {}) });
  }
}
