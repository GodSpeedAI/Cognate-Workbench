// Git inside a sandboxed (bubblewrap) world. The repository there is agent-writable, so its hooks,
// filters and settings may only ever run behind the sandbox. Nothing of the host goes in except
// the person's name, email and global ignore rules.
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";

export const SANDBOX_KIND = "linux-bubblewrap";
/** Where that sandbox mounts the workspace. */
export const SANDBOX_ROOT = "/workspace";

/** Under the sandbox's default output limit; a longer output is cut instead of ending the command. */
const OUTPUT_CAP = 768 * 1024;
/** The sandbox's own /tmp, new for every command. */
const IGNORES = "/tmp/person-ignore";
// A fixed script: the command arrives as positional arguments, never as script text.
const BOUNDED = `printf %s "$1" > ${IGNORES}; shift; "$@" | head -c ${OUTPUT_CAP + 1}; status=\${PIPESTATUS[0]}; [ "$status" = 141 ] && status=0; exit "$status"`;

export interface Identity { readonly name: string; readonly email: string }

/** The same provider with environment variables passed as arguments of `env` (the sandbox takes
 *  only locale variables), the person's identity added, and output bounded. */
export function sandboxedGitProvider(provider: ExecutionWorldProvider, identity: Identity | undefined, ignores = ""): ExecutionWorldProvider {
  const fixed: Readonly<Record<string, string>> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.excludesFile",
    GIT_CONFIG_VALUE_0: IGNORES,
    ...(identity ? {
      GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email,
      GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email,
    } : {}),
  };
  return {
    worldId: provider.worldId,
    kind: provider.kind,
    metadata: provider.metadata,
    fileSystem: provider.fileSystem,
    process: {
      exec: async (spec, options) => {
        const { env, ...rest } = spec;
        const variables = Object.entries({ ...env, ...fixed }).map(([key, value]) => `${key}=${value}`);
        const result = await provider.process.exec({ ...rest, argv: ["/usr/bin/bash", "-c", BOUNDED, "bounded", ignores, "/usr/bin/env", ...variables, ...spec.argv] }, options);
        // The byte over the cap says the output was cut: whoever reads it must know.
        return Buffer.byteLength(result.stdout) > OUTPUT_CAP ? { ...result, truncated: true } : result;
      },
    },
    dispose: () => provider.dispose(),
  };
}
