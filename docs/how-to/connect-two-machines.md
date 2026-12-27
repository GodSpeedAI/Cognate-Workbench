# Connect two machines

Lets a team in one Workbench give a step of its work to a team in another. Each keeps its own database, people and rules. There is no shared server.

SEA-Forge decides about that work, on each machine its own: before it is sent, before it is taken on, and before every further step. Workbench by itself allows none of it.

## What you need

- Workbench on both machines.
- SEA-Forge and RealityTrace switched on for both, as [SEA-Forge authority](../sea-forge-authority.md) describes: the contained posture, `COGNATE_GOVERNANCE=sea-forge` and the `COGNATE_REALITYTRACE_` settings. Without them an invitation is refused and says so. One machine by itself needs none of this.
- An address the asking machine can reach over HTTPS. [Tailscale](https://tailscale.com) is the simplest way.
- A started organization on the machine that will do the work.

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

Without Horizon, call these capabilities. Only a person can.

| Capability | What it does |
| --- | --- |
| `cell.invite` | Lets one machine ask one team, until a date and within limits. `uses: [{resource, amount}]` says what each case takes up of things there is only so much of |
| `cell.join` | Uses the code. Give `url` when this machine has a door of its own. Returns a `participant` such as `cell:cell_1a2b…` |
| `cell.list` | Who may ask here, whom this machine may ask, and what each of those offers now |
| `cell.renew` | Sets a new date, and new limits if you give them. Names and teams stay as they are |
| `cell.withdraw` | Ends it, from either side |

Give the `participant` a role with `institution.propose` or `institution.rebind`, as a holder of the kind `institution`; until then nothing is asked of it. `cell:any:<name of the team>` gives each case to a connected machine that offers that team and has room when the case needs it.

## Allow it in SEA-Forge

Add the rules to `policy.yaml` on each machine. `cell.list` shows both names: `cellId` is this machine, `mayAskUs` and `weMayAsk` name the other one.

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

Then make sure that no other rule lets this work through. A rule that allows every capability also allows this one. Name in that rule whom it is for:

```yaml
  - name: workbench-capabilities
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
    subjects: ["actor:local/operator", "actor:local/system"]
```

Both machines also need the `evidence` and `settlement` rules from [SEA-Forge authority](../sea-forge-authority.md). With `requires_approval: true` in a cell rule, a person decides each time, in **Needs You**. A yes is for that one request, or that one step.

SEA-Forge reads the policy for every question. Take a rule out and a step still waiting for a `cell:any` destination does not start. A send already allowed is reused for five minutes, so a retry of it can still go out in that time. Withdrawing a permission in Workbench stops a step at once.

## What holds

| Situation | What happens |
| --- | --- |
| The other machine is off or cannot be reached | The step stays open and says so. It is never counted as done |
| Either Workbench stops in the middle | It goes on where it was. The same step is asked for under the same name, so it is done once |
| SEA-Forge is stopped, on either side | Nothing further starts. The step says what it waits for, and goes on by itself |
| SEA-Forge refuses | Nothing is done. The case stops and both sides say why. **Try again** asks SEA-Forge anew |
| The permission has run out | Nothing new is taken, and no further step starts. A step that a person already has may still be finished. After `cell.renew`, **Try again** goes on |
| You withdraw the permission | What still runs under it on this machine is stopped, also at other teams here |
| Either side gives a case up | The other one is told, or hears it when it asks next |
| Two machines want the last of something | One gets it. The other waits |
| A machine that holds something is not heard from for a day | Its case is given up and what it held is free again. The day counts only while this machine is running |
| The result comes back | It counts only when it is signed by the other machine, is about this very request, and cites the decision, the evidence and the settlement of SEA-Forge there |

## Limits

- The signature proves which machine said something, not that it is true. The asking machine checks that what is cited is whole and about its request. It cannot read the other one's ledger.
- What is settled is the case as it was recorded: that every step was finished, and that nobody checked their own work. This is fixed when the work is allowed. RealityTrace compares it with the record at the end. Whether the boxes really arrived is for the people and checks in the team to say.
- SEA-Forge knows sending, taking on and going on as three operations. A policy rule cannot tell taking on from going on, because both concern the same team.
- What a step is already doing when a permission is taken back is not cut off. The next step does not start.
- While SEA-Forge is stopped, Workbench on that machine cannot show you much either, because reading and writing its own records is governed too. The other machine shows that the work waits.
