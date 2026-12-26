# Subsystem: assurance and trajectories

## Purpose

Rules decide at the moment an agent acts, the answer is kept with what it was based on, and any work can be read back
from goal to evidence.

## How a step is decided

```text
agent.coding wants to run edit, bash, run_code or team_delegate
  the Expert's own tools and limits
  assurance.gate
    facts Workbench observed itself (src/capabilities/assurance.ts)
    every pack in force for this place (src/assurance/standing.ts)
    each rule alone, in DomainForge's authority engine (src/assurance/decide.ts)
    refuse > unknown > ask > allow, softened by the pack's mode, never by a pack further in
  a refusal is told to the agent; a question waits for a person
  SEA-Forge decides, once, by the tool's own name (src/capabilities/effectAuthority.ts)
```

A fact that is missing for a rule makes the answer *unknown*, and unknown asks a person. If the packs cannot be read, a
person is asked. With no pack in force nothing changes.

## Outside agents and typed commands

The same packs hold for everyone who acts, as far as Workbench can see and stop them.

| Who | Before the step | If a rule refuses |
|---|---|---|
| Workbench's agents and Experts | always asked | the step does not run |
| An outside agent that asks first (`src/agents/agentHarness.ts`) | asked before the person is | the agent hears no, and nobody is bothered |
| An outside agent that does not ask | judged as soon as it is seen | its turn is stopped, and the step is recorded as gone ahead against a rule |
| An outside agent in the sandbox | its change set is asked as a whole | nothing reaches the files |
| A person in the terminal | never held up | noted, on the spot and in the record |

The shell reports typed commands itself (`src/terminal/commands.ts`), in bash 4.4 or newer and in zsh. Kept are the
first line, the folder inside the workspace, the time and the exit code. What a command prints is never read or kept, and
what looks like a secret is hidden. A command that starts with a space, or that `HISTIGNORE` names, is counted and not
named. In a contained workspace the person's shell opens outside the sandbox, in the home folder, with the way to the
workspace typed and not entered: agents can write that folder's Git settings, which many prompts run by themselves. The
person can pause recording, and the pause is on record. A person can say which objective, task or conversation
a terminal is for; its commands then appear in that trajectory.

## The chain

`src/trajectory/chain.ts` follows one piece of work through five parts: goal, rules, work, evidence, kept. Each part
holds, is broken, or is open, names the records it rests on, and carries a fingerprint that covers every part above it.
Nothing is stored: `trajectory.read` and `trajectory.chains` work it out from the records each time. Only one fingerprint
is written down, on something a person keeps for reuse. If the record it was kept on is no longer the same, the chain
breaks at the end and says so. Horizon reads the same chains.

## Packs

Packs and controls are JSON in `assurance/`. A control holds its authority rules, its `.sea` policies, the evidence it
needs, its limits and its own tests. A pack holds requirements, each with its source, the controls that answer it and a
coverage: `supported`, `partial`, `human`, `inapplicable` or `unmapped`. Requirements are described in our own words;
ISO text is not reproduced.

To change a rule, copy a pack in the Assurance view, or import a `.governance-pack.json`. The view shows what would be
looser or stricter and which past decisions would come out differently, before anything is in force. OSCAL catalog,
component definition and assessment results are exported for use elsewhere.

Modes: `audit` notes, `approval` asks a person, `enforce` refuses. A mandatory pack cannot be softened further in.

## What an answer from a checker means

| Word | Means |
|---|---|
| made | A file was generated. Nothing looked at it. |
| well-formed | A tool accepts its form. It says nothing about what the file allows. |
| evaluated | Rules were evaluated on one plan or on what happened. |
| explored | Every state within the stated bounds was looked at. |
| proven | A proof checker judged it. A theorem can hold, be proven false, or be left open. |

An answer that could not be reached is `unavailable`, `over-budget` or `unsupported`. None of them settles anything.

`bun scripts/assurance-tools.ts` installs the checkers pinned in `assurance/tools.json`. They run without network, in a
limit on time and output, in a folder of their own.

## Boundaries

- An outside agent that does not ask is judged after the step. The rule can stop its turn, not undo what it did. Run it in
  the sandbox where that matters.
- Only the kinds of step a rule knows are judged. A tool an outside agent brings along is on record and not judged.
- An agent started by hand in a terminal is named. What it does after that is shown as not seen.
- Terminals on another computer over SSH, macOS's own bash 3.2 and other shells do not report. The terminal says so.
- Secrets are recognised by how they look. One that looks like an ordinary word is kept unless the command starts with a space.
- A fingerprint shows that a record is not what it was. It is not a signature and does not say who changed it.
- Agents can suggest a rule change. Only a person can decide on one, install a pack, answer for a control or start a check.
- A shell command is judged by its text. `authority-stays-put` sees a rule file only when the command names it.
- Packs carry a content hash, not a signature.
- TLA+ output does not carry quantities or policies, and the Cedar output permits everything it can name. The view says so.
- A pack in force is not compliance and not a certificate.

## Trajectories

`src/trajectory/read.ts` builds one trajectory from Expert, run, authority, assurance and Gauntlet records. It does not
write to them. Each link is marked as recorded or as inferred, and a person can reject an inferred one. What a record
does not say is shown as a gap. Exports are redacted, and leave as CEP envelopes for audit or as DomainForge learning
records for training.

## Verified by

`test/J-CHAIN.test.ts`, `test/terminal-commands.test.ts` (real bash and zsh),
`test/assurance.test.ts`, `test/J-ASSURANCE.test.ts`, `test/E2E-assurance.test.ts`, `test/effect-authority.test.ts`,
`test/J-T-trajectory.test.ts`, `test/J-TRAJECTORY-export.test.ts`, `test/J-TRAJECTORY-gauntlet.test.ts`.
