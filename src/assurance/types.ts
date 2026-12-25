// The words governance is written in. A pack is data: nothing here knows any framework, law or standard by name.
export const SCOPES = ["organization", "workspace", "project", "team", "expert", "workflow"] as const;
export type ScopeKind = (typeof SCOPES)[number];
export const SCOPE_WORDS: Readonly<Record<ScopeKind, string>> = { organization: "Everywhere", workspace: "One workspace", project: "One project folder", team: "One team", expert: "One expert", workflow: "One way of working" };
/** `audit` writes down what would have happened, `approval` asks a person, `enforce` refuses. */
export const MODES = ["audit", "approval", "enforce"] as const;
export type Mode = (typeof MODES)[number];
export interface Scope { readonly kind: ScopeKind; readonly ref: string; readonly name?: string }

export type Scalar = string | number | boolean | null;
export interface Rule {
  readonly policy_id: string; readonly modality: "Permission" | "Prohibition" | "Obligation"; readonly priority: number;
  readonly applies_to: Readonly<Record<string, string>>;
  readonly when: Readonly<Record<string, Scalar | { readonly __neq: Scalar }>> | null;
  readonly requires_fact: readonly { readonly fact_path: string; readonly allowed_source_classes: readonly string[]; readonly allowed_source_ids: readonly string[]; readonly evidence_ref_required: boolean; readonly signature_required: boolean }[];
  readonly description: string; readonly evidence_ref: string | null;
}
export interface Flow { readonly resource: string; readonly from: string; readonly to: string; readonly quantity: number }
/** A statement about the work, as a `.sea` policy, and the engines meant to look at it. */
export interface Statement { readonly id: string; readonly title: string; readonly sea: string; readonly engines: readonly string[] }
/** Something to look for in everything that can happen. */
export interface Question { readonly id: string; readonly title: string; readonly resource: string; readonly reaches: string; readonly through: string }
export type PackTest =
  | { readonly name: string; readonly kind: "rule"; readonly action: string; readonly resource?: string; readonly facts: Readonly<Record<string, Scalar>>; readonly expect: "allow" | "ask" | "refuse" }
  | { readonly name: string; readonly kind: "rego"; readonly policy: string; readonly flows: readonly Flow[]; readonly expect: "holds" | "violated" };
export type EvidenceKind = "verification" | "decision" | "trajectory" | "export";
export interface Control {
  readonly id: string; readonly title: string; readonly words: string;
  readonly rules?: readonly Rule[]; readonly policies?: readonly Statement[]; readonly questions?: readonly Question[];
  readonly evidence?: readonly { readonly kind: EvidenceKind; readonly days: number; readonly words: string }[];
  /** Only a person can say it, and only for so long. */
  readonly person?: { readonly ask: string; readonly days: number };
  readonly limits?: readonly string[]; readonly tests?: readonly PackTest[];
}
export const COVERAGE = ["supported", "partial", "human", "inapplicable", "unmapped"] as const;
export type Coverage = (typeof COVERAGE)[number];
export interface Requirement { readonly id: string; readonly title: string; readonly coverage: Coverage; readonly controls: readonly string[]; readonly why: string; readonly profiles?: readonly string[]; readonly from?: string; readonly until?: string; readonly url?: string }
export interface Pack {
  readonly schema: "godspeed.governance-pack/v1"; readonly id: string; readonly version: string; readonly title: string; readonly kind: string; readonly summary: string;
  readonly owner: string; readonly licence: string; readonly unknown: "ask" | "refuse"; readonly changes?: string;
  readonly sources: readonly { readonly id: string; readonly title: string; readonly publisher: string; readonly version: string; readonly date: string; readonly url?: string; readonly licence: string; readonly note?: string }[];
  readonly profiles: readonly { readonly id: string; readonly title: string; readonly words: string }[];
  readonly requirements: readonly Requirement[]; readonly controls: readonly Control[];
  /** A way of working that keeps every rule, and one that does not. */
  readonly example: readonly Flow[]; readonly counter: readonly Flow[]; readonly targets: readonly string[]; readonly limits: readonly string[];
}
/** A pack in force somewhere. Its content is kept in the log under `packId@version`, so old decisions can be made again. */
export interface Install {
  readonly id: string; readonly packId: string; readonly version: string; readonly hash: string; readonly scope: Scope; readonly mode: Mode;
  /** Nothing further in may switch it off or soften it. */
  readonly mandatory: boolean; readonly off: readonly string[]; readonly profile: string; readonly by: string; readonly at: string;
}
export type Outcome = "allow" | "ask" | "refuse";
/** What one pack said about one action. */
export interface Finding { readonly installId: string; readonly pack: string; readonly hash: string; readonly mode: Mode; readonly scope: Scope; readonly outcome: Outcome; readonly rule?: string; readonly control?: string; readonly words: string; readonly trace: string }
export interface FactValue { readonly path: string; readonly value: Scalar; readonly source_class: "runtime_observed" | "system_of_record" | "manual_approval" | "caller_supplied"; readonly source_id: string; readonly observed_at: string }
export interface Asked { readonly action: string; readonly actor: { readonly id: string; readonly role: string }; readonly resource?: { readonly id?: string; readonly type?: string }; readonly at: string }
export interface Place { readonly workspace?: string; readonly project?: string; readonly team?: string; readonly expert?: string; readonly workflow?: string }
/** `under` is every pack that was asked, as it was set then: with the facts, all it takes to make the decision again. */
export interface Verdict { readonly under: readonly Pick<Install, "id" | "packId" | "version" | "hash" | "scope" | "mode" | "off">[]; readonly outcome: Outcome; readonly words: string; readonly findings: readonly Finding[]; readonly asked: Asked; readonly facts: readonly FactValue[]; readonly place: Place }

/** How far a result reaches. One is never shown as another. */
export type Level = "made" | "well-formed" | "evaluated" | "explored" | "proven";
export type Standing = "holds" | "violated" | "open" | "made" | "unsupported" | "unavailable" | "over-budget" | "stopped" | "failed";
export interface Proposition { readonly id: string; readonly title: string; readonly standing: Standing; readonly words: string }
/** One state on the way to something that must not happen. */
export interface TraceStep { readonly n: number; readonly words: string; readonly held: Readonly<Record<string, string>>; readonly moved?: { readonly what: string; readonly from: string; readonly to: string } }
export interface MadeFile { readonly path: string; readonly bytes: number; readonly hash: string; readonly text?: string }
export interface CheckResult {
  readonly id: string; readonly subject: Subject; readonly subjectName: string; readonly pack?: string; readonly packHash?: string; readonly target: string;
  readonly level: Level; readonly standing: Standing; readonly words: string; readonly propositions: readonly Proposition[]; readonly steps?: readonly TraceStep[];
  readonly tool?: { readonly name: string; readonly version: string; readonly hash?: string }; readonly model: string; readonly modelHash: string; readonly files: readonly MadeFile[];
  /** What the tool itself wrote, unchanged up to the size kept. */
  readonly output: string; readonly outputBytes: number; readonly outputHash: string; readonly facts?: { readonly flows: readonly Flow[] };
  readonly at: string; readonly ms: number; readonly by: string; readonly limits: readonly string[];
}
export type Subject = { readonly kind: "pack"; readonly id: string } | { readonly kind: "counter"; readonly id: string } | { readonly kind: "team"; readonly id: string } | { readonly kind: "work"; readonly id: string } | { readonly kind: "file"; readonly workspaceId: string; readonly path: string };
export interface Proposal { readonly id: string; readonly change: Change; readonly why: string; readonly by: string; readonly byKind: string; readonly at: string; readonly effect: string; readonly state: "waiting" | "accepted" | "refused"; readonly decidedBy?: string; readonly decidedAt?: string }
export type Change =
  | { readonly kind: "install"; readonly packId: string; readonly version: string; readonly scope: Scope; readonly mode: Mode; readonly mandatory: boolean; readonly off: readonly string[]; readonly profile: string }
  | { readonly kind: "remove"; readonly installId: string }
  | { readonly kind: "pack"; readonly pack: Pack };
export interface Attestation { readonly controlId: string; readonly words: string; readonly by: string; readonly at: string; readonly until: string }
export interface Budget { readonly secondsPerRun: number; readonly secondsPerDay: number }
export const DEFAULT_BUDGET: Budget = { secondsPerRun: 60, secondsPerDay: 1_200 };
