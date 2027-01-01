# Cognate Workbench — agent instructions

This repository is the independently maintained Cognate Workbench application. Its authoritative app model is `.sea/interaction/interaction-model.sea`; preserve its semantic IDs unless performing an explicit data migration. The Cognate framework is an npm dependency (`@godspeedai/cognate-*`); do not import its monorepo source, vendored tarballs, or workspace aliases.

Read `.agents/skills/building-with-cognate/SKILL.md` and its two companion skills `deriving-interaction-domain-models` and `domainforge-sea` before changing models or capabilities. Keep the model → explicit capability binding → journey tests → evidence sequence.

Use Bun 1.4+, Just, and `just verify`. Run `just typecheck` and targeted `bun test` suites before changing UI or agent behavior. Default persistence is PostgreSQL/pg0 via `src/store.ts`; CI may set `COGNATE_POSTGRES_URL` to use an externally managed PostgreSQL service.

Keep feature changes separate from migration cleanup. Do not remove Cognate's original reconstruction until standalone verification passes. See `MIGRATION.md` for the provenance snapshot and exclusions. Treat the single-operator development authenticator as a known security limitation; do not claim the app is production hardened.

Commit often at meaningful milestones.

Check and update `CURRENT_STATUS.md` and `.agents/CURRENT_STATUS.jsonl` frequently during development and before starting work.

## Merging and publishing

**Merging and publishing need evidence.** Automation merges a pull request or publishes a commit only after GodSpeedAI/SEA-Forge's `verified-commit` said yes about that exact commit. The checks that count are in `.github/release-evidence.json`. Put its `evidence` job before any new job that can publish; `release-guard` in CI refuses one without it. To merge: `python3 -I <SEA-Forge>/.github/actions/verified-commit/evidence.py merge --repo <owner>/<repo> --pr <n>`, and only on exit 0 merge the commit it names: `gh pr merge <n> --squash --match-head-commit <that commit>`. "No check failed" is not evidence. Only the owner overrides.

## Standing duties: two rules the code enforces

- **Only `src/institutions/rights.ts` sets a duty to work, gives it more or renews it.** Those fields are `readonly` everywhere else, and the functions need a `Leave`, which comes from `ownerLeave` or `changeLeave`. Do not cast round it.
- **Only `src/institutions/authority.ts` says whether a case is settled.** Show it with `settledDoubts` and `settlementShown`; count or pass it on with `recordedSettlement`.

`test/rights-boundary.test.ts` fails when either is bypassed. `test/duty-model.test.ts` makes up histories from a seed and checks the rules after every act. When a review finds a case they miss, add the act or the rule to the model first, see it fail, then fix the code.
