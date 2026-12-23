# Linux contained workspaces

Workbench runs agent effects (process launches and file writes) only in contained or explicitly
connected remote workspaces. This is the **execution posture**, set per server by
`COGNATE_EXECUTION_POSTURE`:

| Posture | Agent commands and writes in a **local** workspace | How to get it |
|---|---|---|
| `contained` (default) | refused; the folder shows as Read only, with the way into the sandbox | nothing to set |
| `uncontained-local` | run on this computer as the operator; path checks are not a sandbox | `COGNATE_EXECUTION_POSTURE=uncontained-local` |

The guard sits on the execution-world registry, so it covers the base local world and every
local-kind world registered later (cognitive directory-copy forks included). `/health` reports
`execution.posture`, and the folder pickers label the choices by posture. A connected external
CLI agent runs on this computer under its own rules, whatever this table says.

Containment itself is still an explicit choice for each workspace, made by selecting a Linux
contained workspace below.

## Set it up in the app

1. Install bubblewrap 0.12.0 or newer.
2. Open a folder. While nothing is set up it is **Read only**; choose **Let agents edit safely**
   next to the message box.
3. The dialog shows the program Workbench found (path, version, source, SHA-256). Confirm
   "I installed this program and trust it". The folder moves into the sandbox and keeps its
   conversations. No restart is needed.

Workbench looks only in `/usr/bin`, `/usr/local/bin` and `~/.local/bin` (never `PATH`). Before you
trust it, it runs only a program that is root's, in folders only root can change. Any other (such as
one in `~/.local/bin`) is shown by path and digest, and is run and checked after you trust it. A
program inside a folder agents can use is never offered. A distro package older than 0.12.0 counts
as fixed only when the changelog line naming the CVE is an unindented `- ` entry with nothing nested under it that is
nothing but a statement of the fix, such as "- Fix CVE-2026-87766". Anything else counts as not confirmed. Debian and
Ubuntu changelogs indent their entries, so on those distributions use 0.12.0 or newer. When the program is missing, too old, had
its fix dropped, or user namespaces are blocked, the dialog shows the commands for this Linux
distribution; run them yourself and choose **Check again**. See
[the fixture provenance record](bubblewrap-fixture-provenance.md) for a source build.

Trusting is `containment.attest`: only the operator, directly, may call it. It measures again,
refuses if anything differs from what was shown, records a `containment.attested` event (who, what,
when) and writes `containment.json` in the data home with mode 0600. No contained folder may contain
the data home, so a sandboxed agent cannot read or change it. A running server takes the settings
once; to change them, restart and trust again.

At every start and before every command the program's digest is checked. If it changed, agents can
neither run nor edit until it is trusted again (after a restart if the server was already using it).
There is no fallback to running on this computer. `cognate-workbench doctor` reports the same state.

macOS and Windows have no Linux sandbox. On Windows, run Workbench inside WSL or add a WSL
distribution as a place to work; on macOS, add a Linux computer over SSH.

## Inside the sandbox

| Works | Does not |
|---|---|
| the folder's own files, including `node_modules` | any network (no installs or downloads) |
| the system's programs in `/usr/bin`: `git`, `python3`, a system `node`/`npm`/`cargo` | tools installed in your home folder (nvm, mise, rustup, pyenv) |
| Bun (the one running Workbench), `bun test`, `bun run` | your git identity and other dotfiles (`HOME` is empty) |

Run installs in your own terminal, then let the agent work on the result. A command that fails for
one of these reasons says so in its output. Mounting tool folders from your home directory is not
possible: the execution provider (`@godspeedai/cognate-execution`) mounts only public system
directories.

## A host policy file

A fixed host (CI, managed installs) can set `COGNATE_LINUX_CONTAINMENT_CONFIG` to a file the
operator owns; it takes precedence over the app's settings and cannot be changed from the app.
`bun scripts/containment-config.ts [--bwrap <path>] [--source "<where it was built>"] --attest --out containment.json`
writes one.

```json
{
  "executablePath": "/absolute/path/to/reviewed/bwrap",
  "provenance": {
    "operatorVerified": true,
    "binarySha256": "<64 lowercase hex characters>",
    "version": "<version reported by the reviewed binary>",
    "source": "<reviewed source and build provenance>",
    "patchedCve202687766": true
  },
  "runtimeRoots": ["/usr/bin", "/usr/lib", "/bin", "/lib", "/lib64"],
  "bunExecutable": "/absolute/path/to/bun",
  "timeoutMs": 120000,
  "maxOutputBytes": 1048576
}
```

The host permits only the public directories `/usr/bin`, `/usr/lib`, `/usr/lib64`, `/bin`, `/lib`
and `/lib64`. Limits are 1–300,000 ms and 1 KiB–16 MiB; neither is a CPU, memory, process-count or
disk quota. The provenance fields are the operator's assertions; a matching hash alone does not
prove a binary carries a fix. Keep the launcher and Bun outside every workspace.

## Open a folder

Once the computer is set up, **Add workspace** opens a folder sandboxed by default; **Read only for
agents** is the other choice. A folder already open read only moves into the sandbox from the
message box and keeps its conversations. Selection never falls back to uncontained execution.

Workbench accepts only the selected directory as browser input. It resolves the directory to its
canonical path, rejects `/`, and rejects a root that contains the protected Workbench home. The
world identity binds that canonical root to the host configuration. On restart, Workbench restores
the world only when the host configuration still matches; without it, the saved world remains
unavailable rather than switching to local execution.

The native provider gives child processes private Linux namespaces, denies network access, mounts
the selected workspace writable, and mounts configured runtime directories read-only. The host
application itself remains outside containment. Selecting a directory also exposes all content
already in that directory, including any sensitive files or hard links; choose and inspect the
workspace accordingly.

## Verification and limits

The ordinary unit tests cover host-config validation, direct-human-only selection, restart refusal,
and failure behavior. The opt-in Workbench integration test exercises real Linux namespace
execution, workspace file access, sibling-file and loopback denial, restart, and changed-binary
refusal. The browser tests cover the first run (from an empty data home to an agent edit, with the home
folder, data home and network observed unreachable from outside: `test/E2E-sandbox-first-run.test.ts`)
and the explicit UI choice. These OS tests
need Linux namespace support, a reviewed host attestation, and the controlled PostgreSQL test
fixture; they are not ordinary CI checks.

The feature does not isolate the Workbench process, classify secrets inside a selected directory,
provide aggregate resource quotas, or establish production readiness. Independent security review
and deployment-specific hardening remain necessary.
