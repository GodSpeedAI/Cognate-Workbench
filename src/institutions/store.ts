// Institution and case records, each in its own tenant-partitioned shared-state thread of the store the Experts use.
// Only the system caller writes them (the app policy refuses anyone else).
import { createHash } from "node:crypto";
import { ServiceError, type Caller, type RuntimeService } from "@godspeedai/cognate-runtime-api";
import { fingerprint, json } from "../experts/state.ts";

export const INSTITUTIONS_THREAD_PREFIX = "institutions:";
export const registryThread = `${INSTITUTIONS_THREAD_PREFIX}registry`;
/** Fixed-size pages for incremental institution registration so writes stay O(page) instead of O(total teams). */
export const REGISTRY_PAGE_SIZE = 32;
export const registryPageThread = (page: number): string => `${INSTITUTIONS_THREAD_PREFIX}registry-page:${page}`;
export const institutionThread = (id: string): string => `${INSTITUTIONS_THREAD_PREFIX}record:${id}`;
export const caseThread = (id: string): string => `${INSTITUTIONS_THREAD_PREFIX}case:${id}`;
export const mandateThread = (id: string): string => `${INSTITUTIONS_THREAD_PREFIX}mandate:${id}`;
export const mandateHistoryThread = (id: string, page: number): string => `${INSTITUTIONS_THREAD_PREFIX}mandate-history:${id}:${page}`;
export const signalThread = (key: string): string => `${INSTITUTIONS_THREAD_PREFIX}signal:${key}`;
/** An observation nobody listened for. Kept apart, so that one who listens later still gets it if it happens again. */
export const unheardThread = (key: string): string => `${INSTITUTIONS_THREAD_PREFIX}unheard:${key}`;
/** Older dispositions of one mandate, in fixed pages, so that none is dropped and no record grows without end. */
export const dispositionThread = (id: string, page: number): string => `${INSTITUTIONS_THREAD_PREFIX}mandate-dispositions:${id}:${page}`;
/** What is open, waited for or due next. It grows with the work under way, never with the number of teams. */
export const workThread = `${INSTITUTIONS_THREAD_PREFIX}work`;
/** The mandates, spread over a fixed number of records, so that changing one rewrites few others. */
export const DUTY_SHARDS = 64;
export const dueThread = `${INSTITUTIONS_THREAD_PREFIX}due`;
export const dutiesThread = (shard: number | string): string => `${INSTITUTIONS_THREAD_PREFIX}duties:${shard}`;
/** Who listens for one event, or serves one purpose. */
export const listedThread = (key: string): string => `${INSTITUTIONS_THREAD_PREFIX}listed:${key}`;
/** What the duties say about one name of the organization: what they change, count on, need or hold back. */
export const aboutThread = (key: string): string => `${INSTITUTIONS_THREAD_PREFIX}about:${bounded(encodeURIComponent(key.trim().toLowerCase()))}`;
/** Short enough for a name of a record, and still its own: a long one is told by its digest, never cut off. */
const bounded = (encoded: string): string => (encoded.length <= 200 ? encoded : `sha256-${createHash("sha256").update(encoded).digest("hex")}`);
export const conflictThread = (id: string): string => `${INSTITUTIONS_THREAD_PREFIX}conflict:${id}`;
/** A change an agent proposed, the names of the latest ones, and what a person said no to not long ago. */
export const changeThread = (id: string): string => `${INSTITUTIONS_THREAD_PREFIX}change:${id}`;
export const changesThread = `${INSTITUTIONS_THREAD_PREFIX}changes`;
export const declinedThread = (key: string): string => `${INSTITUTIONS_THREAD_PREFIX}declined:${key}`;
/** The cells this one may ask, and those that may ask it. */
export const cellsThread = `${INSTITUTIONS_THREAD_PREFIX}cells`;
/** One name put to SEA-Forge, written before it is. */
export const askedThread = (operation: string): string => `${INSTITUTIONS_THREAD_PREFIX}asked:${operation}`;
export const resourcesThread = `${INSTITUTIONS_THREAD_PREFIX}resources`;
/** Under the 1 MiB event envelope, with room for its metadata. */
const MAX_RECORD_BYTES = 900 * 1024;

export async function readRecord<T>(service: RuntimeService, caller: Caller, threadId: string): Promise<{ record: T | undefined; version: number }> {
  const got = await service.readSharedState(caller, { threadId });
  return { record: got.version === 0 ? undefined : (structuredClone(got.state) as unknown as T), version: got.version };
}

export async function writeRecord(service: RuntimeService, caller: Caller, threadId: string, record: unknown, expectedVersion: number): Promise<number> {
  const snapshot = json(record);
  if (Buffer.byteLength(JSON.stringify(snapshot)) > MAX_RECORD_BYTES) throw new Error("This record has grown too large to keep. Retire it and propose a new one");
  try {
    return (await service.updateSharedState(caller, { threadId, update: { snapshot }, expectedVersion, idempotencyKey: `${threadId}:${expectedVersion}:${fingerprint(snapshot)}` })).version;
  } catch (error) {
    if (error instanceof ServiceError && error.code === "failed_precondition") throw new ServiceError("failed_precondition", "This changed while you were working on it. Look at it again; nothing was saved.");
    throw error;
  }
}
