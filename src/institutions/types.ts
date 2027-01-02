// An institution is a reviewed DomainForge `institution.json` (contract 2) plus who holds each role (contract 3), made to
// work with the Experts, Teams, arrangements and Assignments that already exist. Nothing here is another registry of agents.
import type { Arrangement } from "../experts/arrangement.ts";
import type { Slot } from "./authority.ts";

/** `institution`: the role is held by another team, here or in another cell. Its step is a case of that team. */
export const SUBSTRATES = ["person", "expert", "program", "institution", "unassigned"] as const;
export type Substrate = (typeof SUBSTRATES)[number];
export type Facts = Record<string, string | number | boolean>;

export interface Binding { readonly role: string; readonly substrate: Substrate; readonly participant: string; readonly actorId?: string; readonly instructions: string; readonly reason: string }

export interface Interaction {
  readonly id: string; readonly semantic_ref: string; readonly resource?: string; readonly from?: string; readonly to?: string;
  readonly performed_by: string; readonly kind: "intake" | "work" | "review" | "decision" | "settlement";
  readonly after: readonly string[]; readonly reviews: string | null; readonly when: string | null;
  readonly requires_person: boolean; readonly evidence: string | null; readonly within_minutes?: number | null;
}
export interface Manifest {
  readonly schema_version: "domainforge-institution/v1"; readonly namespace: string; readonly world_ref: string;
  readonly roles: readonly { readonly name: string; readonly semantic_ref?: string; readonly units?: readonly string[]; readonly independent_of?: readonly string[]; readonly may_be?: readonly string[] }[];
  readonly interactions: readonly Interaction[];
  readonly policies: readonly { readonly name: string; readonly kind?: string; readonly modality?: string; readonly rationale?: string; readonly tags?: readonly string[]; readonly separates?: readonly string[] }[];
  readonly measures?: readonly { readonly name: string; readonly semantic_ref?: string }[];
  readonly units?: readonly { readonly name: string; readonly roles?: readonly string[] }[];
  /** What else the model says follows from what, where a projection carries it. */
  readonly relations?: readonly { readonly from: string; readonly to: string; readonly kind?: string }[];
  readonly gaps: readonly { readonly code: string; readonly element?: string; readonly meaning: string; readonly blocks: boolean }[];
}

/** What stands in the order of work: a stage carried by a Team, or one step a person or a program does. */
export interface PlanItem {
  readonly kind: "team" | "person" | "program" | "institution";
  readonly interactions: readonly string[];
  readonly when: string | null;
  /** For a stage: the arrangement, where an Expert's place is taken by the participant's key until the Experts exist. */
  arrangement?: Arrangement;
  /** Part id in the arrangement to interaction id. */
  readonly parts?: Record<string, string>;
  teamId?: string;
}

export interface Revision { readonly revision: number; readonly bindings: readonly Binding[]; readonly items: PlanItem[]; readonly at: string; readonly by: string;
  /** Steps a person approved to leave out, or to do without asking whether they apply. */
  readonly without?: readonly string[]; readonly always?: readonly string[] }

export interface Institution {
  readonly schema: 1;
  readonly institutionId: string; title: string; readonly worldRef: string; manifestDigest: string; manifest: Manifest;
  /** The model itself came along, and DomainForge here read it as the one `worldRef` names. */
  readonly modelRead?: boolean;
  status: "proposed" | "active" | "retired";
  revision: number; revisions: Revision[];
  expertIds: string[]; teamIds: string[];
  /** The cases shown. Finished ones beyond the limit leave this list and keep their own record. */
  caseIds: string[];
  /** A team made for one piece of work, by the team named here and out of its own steps and people. */
  readonly temporary?: { readonly of: string; readonly change: string; readonly until: string; readonly mandateId: string | null };
}

export type StepStatus = "pending" | "waiting" | "working" | "done" | "skipped" | "failed";
export interface CaseStep {
  status: StepStatus; startedAt?: string | null; endedAt?: string | null; durationMs?: number; assignmentId?: string | null;
  output?: string; verdict?: "holds" | "fails" | null; tokens?: number | null; note?: string; by?: string;
  /** A person said to do a step whose condition could not be read. */
  forced?: boolean;
  /** A person was asked to do it. A step that waits without this waits for a fact that says whether it applies, and has not begun. */
  asked?: true;
  /** Who did the work inside another team, so that nobody settles here what they did there. */
  workers?: readonly string[];
  /** Everyone who had a hand in it, kept when the case went to other holders. From then on this counts, not who holds the role. */
  did?: readonly string[];
  /** What the Expert that did it wants looked at. Read once, by its name, and never acted on as it stands. */
  offer?: { readonly proposal?: Record<string, unknown>; readonly conflict?: Record<string, unknown>; readonly conflicts?: Record<string, unknown>[] };
  /** The time agreed for it had run out, and that was told once. */
  late?: string; /** A team that listens for it took it up, so nobody is asked. */ told?: true;
  /** From when its time counts, when a person gave it the same time again. */
  from?: string;
  /** The signed answer of the cell that settled it, whole, so that anyone can check it again. */
  receipt?: unknown;
  /** Not started: SEA-Forge, or a person asked by it, has not said yet that it may. The note says which. */
  held?: true;
}
/** What opened a case when no person did. `chain` names every mandate and institution before it, so that none starts itself. */
export interface Origin { readonly kind: "mandate" | "institution" | "cell"; readonly id: string; readonly step?: string; readonly chain: readonly string[]; /** The cell it is done for in the end, when a team here handed it on. */ readonly cell?: string; /** The very permission that cell asked under, and what its own SEA-Forge wrote down for it. */ readonly permission?: string; readonly under?: string; /** Resource scope inherited from the originating cell request, carried across local relays without double-booking local capacity. */ readonly claims?: readonly { readonly resource: string; readonly amount: number }[] }
export interface InstitutionCase {
  readonly schema: 1;
  readonly caseId: string; readonly institutionId: string;
  /** The revision this case started with. It keeps it, unless a person moves the open cases to whoever holds the role now. */
  revision: number;
  facts: Facts; text: string; doneWhen: readonly string[]; evidence?: string; readonly workspaceId: string; readonly openedAt: string; readonly openedBy: string;
  status: "running" | "waiting" | "stopped" | "done"; reason: string;
  /** It stopped because somebody who worked on it would have to check or settle it. Trying again helps only with another holder. */
  another?: true;
  steps: Record<string, CaseStep>;
  /** The Team run that carries each stage, by its place in the plan. */
  /** What a stage was given out with. The message is kept until the hand-over is on record, so asking again asks the same. */
  runs: Record<string, { try: number; message?: string; assignmentId?: string; /** The Team has it now, whatever its single steps say. */ out?: true; childId?: string; /** Given to another team. */ elsewhere?: true; /** What it was asked with, so that asking again asks the same. */ facts?: Facts; /** The cell that was chosen for it. */ cell?: string; /** The team chosen for it, where the role is held by whichever team can. */ to?: string; /** What the Team's coordinator asked for in its own return. Read once, by its name. */ offer?: { readonly assignmentId: string; readonly holder: string; readonly proposal?: Record<string, unknown>; readonly conflict?: Record<string, unknown>; readonly conflicts?: Record<string, unknown>[] } }>;
  readonly origin?: Origin;
  /** What it was to pay when another team's case handed over its own facts. That was allowed there. 0 when an Expert asked for it in its own words. */
  readonly handed?: number;
  /** What tries before this one used. A step that is done again starts from nothing; what it cost stays counted. */
  earlierTokens?: number;
  /** Why nothing new is started in it: what allowed it has run out, or asks for a person first. */
  held?: { readonly why: "expired" | "ended" | "asks" | "payment"; readonly words: string; readonly at: string;
    /** What it is to pay that was not counted when it started. Letting it go on allows this much and no more. */ readonly pays?: number };
  /** A person let this one case be finished all the same, bound to the exact hold/revision/expiry/termination it approved. */
  fresh?: { readonly by: string; readonly at: string; readonly for?: string; /** What was allowed before that, for other reasons. */ readonly also?: readonly string[] };
  /** The version of the standing responsibility whose words it is worked by. */
  duty?: number;
  /** A stopped case nobody will take up again. */
  closed?: boolean;
  /** What SEA-Forge allowed for this case, by what it was asked about. */
  permits?: Record<string, Slot>;
  /** For another cell: the digest of what it asked, and what the case takes up of the things there is only so much of. */
  readonly request?: string; readonly claims?: readonly { readonly resource: string; readonly amount: number }[];
}
