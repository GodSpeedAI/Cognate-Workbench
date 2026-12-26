import { outcomes, type Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";
export const outcomesOf = (t: Trajectory) => outcomes(t);
export const candidateKinds = (raw: unknown): readonly string[] => (raw as { offered: { kind: string }[] }).offered.map((c) => c.kind);
