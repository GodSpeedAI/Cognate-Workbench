# Distinct-UID receipt transport fixture

`scripts/test-receipt-peer.sh` is a candidate required Linux CI gate. It is not yet
wired into `authority-settlement (linux)`: the published SEA 0.5.0 stack pin does
not establish that both receipt-only features exist. The integration must first
pin one reviewed full SEA commit containing `authority_settle_receipt`, grouped
socket publication, and the `receipt-relay` CLI. Build both binaries from that
same verified checkout with `cargo build --locked -p sea-forge-server -p
sea-forge-cli`; set `SEA_FORGE_SERVER_BIN` and `SEA_FORGE_RECEIPT_BIN` to their
absolute paths. A CI checkout must compare `git rev-parse HEAD` with its literal
reviewed commit SHA before the build. A missing binary, relay subcommand, server
method, distinct identity, socket group or test input fails this gate. Do not
substitute an unpinned local binary or a fabricated server.

On a disposable Ubuntu runner, `scripts/test-receipt-peer.sh` uses the existing
`nobody` user, the runner's existing non-root primary group, and noninteractive
sudo. It creates a runner-owned temporary parent and a service-owned disposable
cell, runs the real server as nobody, and cleans up. It creates no user, group or
system configuration. Its synthetic unknown-operation request checks refusal
from the wrong peer UID and confirms that the correctly pinned relay reached
the real SEA service under the actor bound to the runner UID. The request-status
lookup withholds the stored outcome, so this establishes transport and admission,
not a valid settlement, a final receipt, or outbox delivery.

After the binary pin is available, wire the script into the required
`authority-settlement (linux)` job as an additional step. Keep the existing
three journeys and their zero-skip gate intact. Qualify this fixture on the
hosted runner, then separately prove a real governed settlement and typed outbox
delivery at the same integrated references.
