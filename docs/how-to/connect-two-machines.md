# Connect two machines

Lets a team in one Workbench give a step of its work to a team in another. Each keeps its own database, people and rules. There is no shared server.

## What you need

- Workbench on both machines.
- An address the asking machine can reach over HTTPS. [Tailscale](https://tailscale.com) is the simplest way.
- A started organization on the machine that will do the work.

## Open the door

Only the machine that will do the work needs a door. It is off unless you name a port:

```sh
COGNATE_CELL_PORT=3310 cognate-workbench
tailscale serve --bg --https=8443 http://127.0.0.1:3310
```

The door listens on this machine only. `tailscale serve` makes it reachable for your own devices. It answers one address, `/cell/v1`, and nothing else of Workbench.

## Invite and join

In Horizon, open **Organization**, then **Teams on other machines**. Invite the other machine to one team, and give `https://<this machine>.<your tailnet>.ts.net:8443` as the address. Send the code to whoever runs the other machine. It works once, within the hour.

Without Horizon, call the capabilities `cell.invite`, `cell.join`, `cell.list` and `cell.withdraw`. Only a person can. `cell.join` returns a `participant` such as `cell:cell_1a2b…`. Give it a role with `institution.propose` or `institution.rebind`, as a holder of the kind `institution`; until then nothing is asked of it.

## What holds

| Situation | What happens |
| --- | --- |
| The other machine is off or cannot be reached | The step stays open and says so. It is never counted as done |
| Either Workbench stops in the middle | It goes on where it was. The same step is asked for under the same name, so it is done once |
| The permission has run out | Nothing new is taken. What was accepted in time is finished |
| You withdraw the permission | What still runs under it on this machine is stopped, also at other teams here |
| The result comes back | It is signed by the other machine and checked against the key exchanged when joining |

## Limits

- The other machine says who took part in its work. The signature proves which machine said so, not that it is true.
- A machine that gives up a case does not tell the other one. The work there ends by its own rules or when you withdraw the permission.
- SEA-Forge does not see this exchange. Its own cell identity is separate.
