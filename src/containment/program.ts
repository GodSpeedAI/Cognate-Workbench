// A sandbox program held open, so that the file that is checked, hashed and run is one and the same: a path can be
// swapped between two looks at it, an open descriptor cannot.
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, open, stat, type FileHandle } from "node:fs/promises";

/** Bubblewrap is well under a megabyte; anything near this is not it, and is not read. */
export const MAX_PROGRAM_BYTES = 16 * 1024 * 1024;

export type ProgramProblem = "missing" | "not-a-file" | "not-executable" | "too-large";

export interface OpenProgram {
  readonly info: Stats;
  readonly sha256: string;
  /** Runs the held file itself, whatever the path now names. */
  readonly runPath: string;
  /** Whether `path` still names this file and its bytes are still the ones hashed. */
  stillAt(path: string): Promise<boolean>;
  close(): Promise<void>;
}

async function digest(file: FileHandle): Promise<string | undefined> {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(64 * 1024);
  for (let at = 0; ;) {
    const { bytesRead } = await file.read(chunk, 0, chunk.length, at);
    if (bytesRead === 0) return hash.digest("hex");
    at += bytesRead;
    if (at > MAX_PROGRAM_BYTES) return undefined;
    hash.update(chunk.subarray(0, bytesRead));
  }
}

export async function openProgram(path: string): Promise<OpenProgram | ProgramProblem> {
  let file: FileHandle;
  // Without O_NONBLOCK a pipe at this path would hold the server until someone wrote to it.
  try { file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch { return "missing"; }
  let held = false;
  try {
    const info = await file.stat();
    if (!info.isFile()) return "not-a-file";
    const runPath = `/proc/${process.pid}/fd/${file.fd}`;
    if ((info.mode & 0o111) === 0 || !(await access(runPath, constants.X_OK).then(() => true, () => false))) return "not-executable";
    if (info.size > MAX_PROGRAM_BYTES) return "too-large";
    const sha256 = await digest(file);
    if (sha256 === undefined) return "too-large";
    held = true;
    return {
      info,
      sha256,
      runPath,
      stillAt: async (at) => {
        const now = await stat(at).catch(() => undefined);
        return now !== undefined && now.dev === info.dev && now.ino === info.ino && now.mode === info.mode && (await digest(file)) === sha256;
      },
      close: () => file.close(),
    };
  } finally {
    if (!held) await file.close();
  }
}
