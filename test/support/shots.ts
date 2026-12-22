// Where browser tests put their screenshots: an ignored folder, so that running the tests changes no tracked file.
// WORKBENCH_UPDATE_SCREENSHOTS=1 writes the committed ones, when they are meant to be refreshed.
import { join } from "node:path";

export const shotsDir = (tracked: string): string =>
  join(import.meta.dir, "..", "..", process.env.WORKBENCH_UPDATE_SCREENSHOTS ? "" : ".tmp", tracked);
