// Reading a whole file of this machine. The size is checked on what is being read, never beforehand:
// a file can be replaced or grow between a question about it and the read.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

/** The most any caller loads whole (the file viewer's limit). Callers with a lower limit pass their own. */
export const MAX_HOST_READ_BYTES = 16 * 1024 * 1024;
const CHUNK = 64 * 1024;
// A named pipe must not hold the server waiting for a writer.
const FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

export class FileTooLargeError extends Error {
  override readonly name = "FileTooLargeError";
  constructor(limit: number) {
    super(`the file is over ${limit / 1024 / 1024} MB and is not loaded`);
  }
}

/** The text of an open file, at most `limit` bytes of it ever being read into memory. */
export async function readBounded(file: FileHandle, limit = MAX_HOST_READ_BYTES): Promise<string> {
  if (!(await file.stat()).isFile()) throw new Error("not a regular file");
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK, limit + 1 - size));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) return Buffer.concat(chunks).toString("utf8");
    size += bytesRead;
    if (size > limit) throw new FileTooLargeError(limit);
    chunks.push(chunk.subarray(0, bytesRead));
  }
}

export async function readFileBounded(path: string, limit = MAX_HOST_READ_BYTES): Promise<string> {
  const file = await open(path, FLAGS);
  try {
    return await readBounded(file, limit);
  } finally {
    await file.close();
  }
}

/** The same, for a caller that cannot wait. */
export function readFileBoundedSync(path: string, limit = MAX_HOST_READ_BYTES): string {
  const fd = openSync(path, FLAGS);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, limit + 1 - size));
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) return Buffer.concat(chunks).toString("utf8");
      size += bytesRead;
      if (size > limit) throw new FileTooLargeError(limit);
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
}
