// What `doctor` says about the sandbox: whether it is set up and still the program that was trusted, and if not, why.
import { CONTAINMENT_ENV, loadContainmentHost } from "./host.ts";
import { measureContainment, type MeasureOptions } from "./measure.ts";

/** `[detail, ok]`. A computer that simply has not been set up is reported, not counted as a failed install. */
export async function containmentCheck(home: string, env: NodeJS.ProcessEnv = process.env, options: MeasureOptions = {}): Promise<[string, boolean]> {
  try {
    const environmentPath = env[CONTAINMENT_ENV];
    const host = await loadContainmentHost({ home, ...(environmentPath ? { environmentPath } : {}) });
    const problem = await host.problem();
    if (problem) return [problem, false];
    const config = host.current();
    if (config) return [`sandbox set up: ${config.executablePath} (${config.provenance.version}) from ${environmentPath ? CONTAINMENT_ENV : "the app's own settings"}`, true];
    const found = await measureContainment(options);
    return [found.usable || found.unverified
      ? `not set up: agents read only. ${found.executablePath} can be used; open a folder and choose "Let agents edit safely"`
      : `not set up: agents read only. ${found.reason}`, true];
  } catch (error) {
    return [error instanceof Error ? error.message : String(error), false];
  }
}
