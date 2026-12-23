// One durable record per steered instruction, keyed by session and id. Whoever delivers it, into a running turn or as a
// turn of its own, first wins a conditional write here; everyone else loses, whatever tab, run or route. Nothing is
// decided from a projection or from memory: what became of a claim is read from the claiming run's own events.
import { ConcurrencyError, RecordConflictError, type DurableStore } from "@godspeedai/cognate-events";

export const STEER_COLLECTION = "workbench-steer";
export const STEER_CHANGED = "workbench.steer.changed";
/** Invocations whose success means the model answered a request. */
const MODEL_CAPABILITIES = new Set(["model.generate", "expert.model.generate"]);

export type SteerState = "waiting" | "claimed" | "taken" | "returned" | "unknown" | "withdrawn";

export interface SteerRecord {
  readonly id: string;
  readonly sessionId: string;
  /** The agent it is for: a harness id, or "native". */
  readonly writtenFor: string;
  /** What the person wrote. */
  readonly text: string;
  /** What a running turn is given: the words with what the page had in front of it. */
  readonly framed: string;
  readonly state: SteerState;
  /** The run it was steered into while waiting. */
  readonly into: string;
  /** The run that claimed it, the step boundary it did so at, and whether that run reports model answers. */
  readonly by: string;
  readonly boundary: string;
  readonly version: number;
  readonly at: number;
}

export interface SteerWords {
  readonly id: string;
  readonly text: string;
  readonly framed?: string;
  readonly writtenFor?: string;
}

export type RunStatus = (runId: string) => Promise<string | undefined>;

type Body = Omit<SteerRecord, "version">;

const key = (sessionId: string, id: string) => `${encodeURIComponent(sessionId)}/${encodeURIComponent(id)}`;
const ENDED = new Set(["completed", "failed", "cancelled"]);

export class SteerRecords {
  constructor(
    private readonly store: DurableStore,
    private readonly tenant: string,
    private readonly runStatus: RunStatus,
  ) {}

  private async read(sessionId: string, id: string): Promise<SteerRecord | undefined> {
    const stored = await this.store.getRecord(STEER_COLLECTION, key(sessionId, id));
    return stored ? { ...(stored.value as unknown as Body), version: stored.version } : undefined;
  }

  /** One conditional write, with the event that tells pages to look again, in the same transaction. */
  private async write(previous: number, body: Body): Promise<SteerRecord> {
    const recordId = key(body.sessionId, body.id);
    await this.store.commit({
      appends: [{
        streamId: `${STEER_COLLECTION}:${recordId}`,
        expectedVersion: previous,
        events: [{
          eventType: STEER_CHANGED,
          schemaVersion: 1,
          occurredAt: new Date().toISOString(),
          tenant: this.tenant,
          correlationId: `session:${body.sessionId}`,
          causationId: null,
          runId: null,
          scopeId: body.sessionId,
          payload: { sessionId: body.sessionId, id: body.id, state: body.state },
          metadata: { standing: "enforcement" } as never,
        }],
      }],
      records: [{ collection: STEER_COLLECTION, id: recordId, expectedVersion: previous, value: body as never }],
    });
    return { ...body, version: previous + 1 };
  }

  /** Read, decide, write; decide again when someone else wrote first. */
  private async change(sessionId: string, id: string, decide: (record: SteerRecord | undefined) => Body | undefined): Promise<SteerRecord | undefined> {
    for (let attempt = 0; ; attempt++) {
      const stored = await this.read(sessionId, id);
      const settled = stored ? await this.settle(stored) : undefined;
      const next = decide(settled);
      try {
        if (next) return await this.write(stored?.version ?? 0, next);
        // What was found out about a claim is kept, unless it could not be read.
        if (stored && settled && settled.state !== stored.state && settled.state !== "unknown") return await this.write(stored.version, body(settled));
        return settled;
      } catch (error) {
        if (attempt < 20 && (error instanceof RecordConflictError || error instanceof ConcurrencyError)) continue;
        throw error;
      }
    }
  }

  /** What the runs' own records say has happened since the record was written. */
  private async settle(record: SteerRecord): Promise<SteerRecord> {
    if (record.state === "waiting") {
      const status = record.into ? await this.runStatus(record.into) : undefined;
      return status !== undefined && ENDED.has(status) ? { ...record, state: "returned" } : record;
    }
    if (record.state !== "claimed") return record;
    // Status first: a run that had ended by then has no further answer to add.
    const status = await this.runStatus(record.by);
    const events = await this.store.readAll({ runId: record.by });
    let claimed = false;
    for (const event of events) {
      if (event.eventType !== "run.invocation") continue;
      const capability = (event.metadata as { capability?: string }).capability ?? "";
      const payload = event.payload as { readonly result?: { readonly won?: readonly { readonly id: string }[] } } | null;
      if (capability === "steer.claim") claimed ||= payload?.result?.won?.some((w) => w.id === record.id) === true;
      else if (claimed && payload?.result !== undefined && MODEL_CAPABILITIES.has(capability)) return { ...record, state: "taken" };
    }
    if (status === undefined) return { ...record, state: "unknown" };
    if (!ENDED.has(status)) return record;
    // An outside agent's answers are not recorded one by one: unless its turn finished, it cannot be known what it got.
    if (record.writtenFor !== "native" && record.boundary === "turn") return { ...record, state: status === "completed" ? "taken" : "unknown" };
    return { ...record, state: "returned" };
  }

  /** The person sends it. Sending the same id again changes nothing: the first words stay. */
  put(sessionId: string, words: SteerWords, into: string): Promise<SteerRecord | undefined> {
    return this.change(sessionId, words.id, (record) =>
      record ? undefined : fresh(sessionId, words, { state: into ? "waiting" : "returned", into }));
  }

  /** The person sends it again, into a run or as a turn. Not once it was taken up, is being given, or was withdrawn. */
  resend(sessionId: string, id: string, into: string): Promise<SteerRecord | undefined> {
    return this.change(sessionId, id, (record) =>
      record && (record.state === "waiting" || record.state === "returned" || record.state === "unknown")
        ? { ...body(record), state: into ? "waiting" : "returned", into, by: "", boundary: "" }
        : undefined);
  }

  /** The person takes it back. A withdrawal of words the server never got stops them arriving later. */
  withdraw(sessionId: string, words: SteerWords): Promise<SteerRecord | undefined> {
    return this.change(sessionId, words.id, (record) => {
      if (!record) return fresh(sessionId, words, { state: "withdrawn", into: "" });
      return record.state === "waiting" || record.state === "returned" || record.state === "unknown" ? { ...body(record), state: "withdrawn" } : undefined;
    });
  }

  /**
   * A run claims what it is about to give its model: the words offered to it (its own turn's, or ones that came another
   * way) and, between steps, those steered into it. Returns the ones it won. The same run at the same boundary gets the
   * same answer, so a step repeated after a restart neither loses nor doubles them.
   */
  async claim(sessionId: string, runId: string, boundary: string, offered: readonly SteerWords[]): Promise<readonly { readonly id: string; readonly text: string }[]> {
    const steered = boundary === "turn" ? [] : (await this.store.listRecords(STEER_COLLECTION, { sessionId }))
      .map((stored) => stored.value as unknown as Body)
      .filter((record) => record.into === runId && (record.state === "waiting" || (record.state === "claimed" && record.by === runId && record.boundary === boundary)))
      .sort((a, b) => a.at - b.at);
    const won: { id: string; text: string }[] = [];
    // Only the native agent claims between steps, so what is steered into its run must have been written for it.
    for (const words of [...steered.map((r) => ({ id: r.id, text: r.text, framed: r.framed, writtenFor: "native" })), ...offered]) {
      if (won.some((w) => w.id === words.id)) continue;
      const mine = { state: "claimed" as const, by: runId, boundary };
      const record = await this.change(sessionId, words.id, (current) => {
        if (!current) return fresh(sessionId, words, { ...mine, into: "" });
        // Only the agent it was written for gets it; for another one the person writes it again.
        if (current.writtenFor !== (words.writtenFor ?? "native")) return undefined;
        return current.state === "waiting" || current.state === "returned" ? { ...body(current), ...mine } : undefined;
      });
      if (record?.state === "claimed" && record.by === runId && record.boundary === boundary) won.push({ id: record.id, text: record.framed });
    }
    return won;
  }

  /** Every instruction of a session, as it stands now. */
  async list(sessionId: string): Promise<readonly SteerRecord[]> {
    const stored = await this.store.listRecords(STEER_COLLECTION, { sessionId });
    const records: SteerRecord[] = [];
    for (const { value } of stored) {
      const record = await this.change(sessionId, (value as unknown as Body).id, () => undefined);
      if (record) records.push(record);
    }
    return records.sort((a, b) => a.at - b.at);
  }
}

const body = ({ version: _, ...record }: SteerRecord): Body => record;

const fresh = (sessionId: string, words: SteerWords, rest: Partial<Body> & Pick<Body, "state" | "into">): Body => ({
  id: words.id,
  sessionId,
  writtenFor: words.writtenFor ?? "native",
  text: words.text,
  framed: words.framed ?? words.text,
  by: "",
  boundary: "",
  at: Date.now(),
  ...rest,
});
