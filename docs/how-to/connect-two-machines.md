# Connect two machines

Lets a team in one Workbench give a step of its work to a team in another. Each keeps its own database, people and rules. There is no shared server.

SEA-Forge decides about that work, on each machine its own: before it is sent, before it is taken on, and before every further step. Workbench by itself allows none of it.

## What you need

- Workbench on both machines. From a checkout, `bun install` and then `bun src/cli.ts start` is the same as `cognate-workbench`.
- SEA-Forge and RealityTrace switched on for both, as [SEA-Forge authority](../sea-forge-authority.md) describes: the contained posture, `COGNATE_LINUX_CONTAINMENT_CONFIG` (with the bubblewrap attestation JSON shown on that page), `COGNATE_GOVERNANCE=sea-forge` and the `COGNATE_REALITYTRACE_` settings. Without them an invitation is refused and says so. One machine by itself needs none of this.
- On each machine its own SEA-Forge server, started before Workbench: `SEA_FORGE_ROOT=<cell folder> SEA_FORGE_SOCKET=<socket> sea-forge-server`. The cell folder holds `server.yaml`, `policy.yaml` and `worlds/interaction-model.sea` (from `.sea/interaction/` in Workbench). `server.yaml` needs the `realitytrace` block of that page too, with the same two folders as `COGNATE_REALITYTRACE_DATA_HOME` and `_STATE_HOME`, and `ledger_signing` (`key_dir` and `key_id`) so SEA-Forge signs verifiable MMR inclusion proofs for decisions and settlements.
- A folder chosen in Workbench on both machines. Without one a case is refused: `Choose a folder in Workbench first. Cases are worked in it`.
- An address the asking machine can reach over HTTPS. [Tailscale](https://tailscale.com) is the simplest way.
- A started organization on the machine that will do the work, and on the asking machine one with a role for the other machine (see below). Start one in Horizon, or with `institution.propose` followed by `institution.activate {institutionId, expectedDigest}`, using the `institutionId` and `digest` that `propose` returns.

## Open the door

The machine that will do the work needs a door. It is off unless you name a port:

```sh
COGNATE_CELL_PORT=3310 cognate-workbench
tailscale serve --bg --https=8443 http://127.0.0.1:3310
```

The door listens on this machine only. `tailscale serve` makes it reachable for your own devices. It answers one address, `/cell/v1`, and nothing else of Workbench. To close it again: `tailscale serve --https=8443 off`.

The asking machine can have a door too. Then it is told at once when its work was given up, and otherwise when it asks next.

## Invite and join

In Horizon, open **Organization**, then **Teams on other machines**. Invite the other machine to one team, and give `https://<this machine>.<your tailnet>.ts.net:8443` as the address. Send the code to whoever runs the other machine. It works once, within the hour.

Without Horizon, call these capabilities. Only a person can. Workbench has no command for this: a script has to call its API the way the browser page does (`POST /cognate.v1.RuntimeService/Invoke` with `Authorization: Bearer <token>` and JSON body `{"capability":"...","input":{...},"idempotencyKey":"<uuid>"}`), using the session token of this start, which is in the served `/app.js`. Do not set `COGNATE_DEV_AUTH` for it. The token is renewed when Workbench restarts. Answering a waiting step with `institution.answer` requires `expectedDigest` from `institution.attention`.

| Capability | What it does |
| --- | --- |
| `cell.invite` | Lets one machine ask one team, until a date and within limits. Takes `{institutionId, name, url, workspaceId, limits: {open, perDay}, expiresAt}`; `workspaceId` is what `workspace.select {path}` returns. Returns `{id, code, joinBy}`. `uses: [{resource, amount}]` says what each case takes up of things there is only so much of |
| `cell.join` | Uses the code: `{code, name}`. Give `url` when this machine has a door of its own. Returns a `participant` such as `cell:cell_1a2b…` |
| `cell.list` | Who may ask here, whom this machine may ask, and what each of those offers now |
| `cell.renew` | Sets a new date, and new limits if you give them. Names and teams stay as they are |
| `cell.withdraw` | Ends it, from either side: `{id}`, the `id` from `cell.invite` or `cell.list` |

The code works for one machine. That machine may use it again, for instance after a lost answer; any other is told `This invitation is used or has run out`, as is one with a wrong code.

Give the `participant` a role with `institution.propose` or `institution.rebind`, as a holder of the kind `institution` (a binding `{role, substrate: "institution", participant}`); until then nothing is asked of it. `cell:any:<name of the team>` gives each case to a connected machine that offers that team and has room when the case needs it.

## Allow it in SEA-Forge

Add the rules to `policy.yaml` on each machine. `cell.list` shows both names: `cellId` is this machine, `mayAskUs` and `weMayAsk` name the other one. `inst-<the team>` is the `institutionId` in `mayAskUs`. The rule that lets the other machine's work be taken on is the one SEA-Forge is asked about as `cell.work.accept`; it matches on the `resources` shown, not on that name.

On the machine that asks:

```yaml
  - name: send-to-the-plant
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
    resources: ["cell:cell_<the machine that works>"]
```

On the machine that works:

```yaml
  - name: take-on-from-the-shop
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
    resources: ["cell:cell_<the machine that asks>/institution:inst-<the team>"]
```

The first rule that matches wins, and a rule that allows every capability also allows this work. So put a refusal for every other machine after the rules above and before the general one:

```yaml
  - name: no-other-machine
    verdict: deny
    actor_role: service
    operation_kind: cognate_capability
    resource_prefix: "cell:"
  - name: workbench-capabilities
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
```

Do not limit the general rule to people (`subjects`): Experts act under their own names, and none of them could work. `resource_prefix` needs SEA-Forge 0.13.0 or later.

Both machines also need the `evidence` and `settlement` rules from [SEA-Forge authority](../sea-forge-authority.md). With `requires_approval: true` in a cell rule, a person decides each time, in **Needs You**. A yes is for that one request, or that one step.

SEA-Forge reads the policy for every question, so a changed `policy.yaml` needs no restart. A rule may carry `expires_at` (RFC 3339) so SEA-Forge itself refuses new steps once it passes. Take a rule out (or let `expires_at` pass) and an unstarted step or unsent retry asks SEA-Forge anew on a fresh turn rather than reusing an earlier permit. Withdrawing a permission in Workbench stops a step at once.

## What holds

| Situation | What happens |
| --- | --- |
| The other machine is off or cannot be reached | The step stays open and says so. It is never counted as done |
| Either Workbench stops in the middle | It goes on where it was. The same step is asked for under the same name, so it is done once |
| SEA-Forge is stopped, on either side | Nothing further starts. The step says what it waits for, and goes on by itself |
| SEA-Forge refuses a step of work already taken on | Nothing is done. The case stops and both sides say why. **Try again** asks SEA-Forge anew |
| SEA-Forge refuses new work on the machine that would do it | Nothing is taken on. The asking machine says `deliver was refused: SEA-Forge does not allow it` (with its own step name). The working machine shows nothing in **Needs You**; the refusal is only in its SEA-Forge ledger |
| The permission has run out | Nothing new is taken, and no further step starts. A step that a person already has may still be finished. After `cell.renew`, **Try again** goes on |
| You withdraw the permission | What still runs under it on this machine is stopped, also at other teams here |
| Either side gives a case up | The other one is told, or hears it when it asks next |
| Two machines want the last of something | One gets it. The other waits |
| A machine that holds something is not heard from for a day | Its case is given up and what it held is free again. The day counts only while this machine is running |
| The result comes back | It counts only when it is signed by the other machine, is about this very request, and cites the decision, the evidence and the settlement of SEA-Forge there |

## Limits

- The asking machine pins the executing cell's SEA-Forge ledger signing key (`ledgerTrust`) when joining or discovering offers, and cryptographically verifies the executing SEA-Forge's Ed25519 checkpoint signatures, MMR inclusion proofs, decision bindings, settlement packet hash, and evidence ledger entries before accepting any completed result. Results with missing, nonexistent, altered, or substituted records are refused even inside a validly cell-signed envelope.
- What is settled is the case as it was recorded: that every step was finished, and that nobody checked their own work. This is fixed when the work is allowed. RealityTrace compares it with the record at the end. Whether the boxes really arrived is for the people and checks in the team to say.
- SEA-Forge knows sending, taking on and going on as three operations. A policy rule cannot tell taking on from going on, because both concern the same team.
- What a step is already doing when a permission is taken back is not cut off. The next step does not start.
- While SEA-Forge is stopped, Workbench on that machine cannot show you much either, because reading and writing its own records is governed too. The other machine shows that the work waits.
