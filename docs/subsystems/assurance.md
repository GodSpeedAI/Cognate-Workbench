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

- The gate covers what agents do through Workbench. A person's terminal, and CLI agents run as they are, are outside it.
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

`test/assurance.test.ts`, `test/J-ASSURANCE.test.ts`, `test/E2E-assurance.test.ts`, `test/effect-authority.test.ts`,
`test/J-T-trajectory.test.ts`, `test/J-TRAJECTORY-export.test.ts`, `test/J-TRAJECTORY-gauntlet.test.ts`.
