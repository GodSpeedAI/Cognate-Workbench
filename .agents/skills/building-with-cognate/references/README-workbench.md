# Standalone Workbench usage

This copy of the Building with Cognate skill was imported from Cognate commit `a4517d005c433d37a1b3ae7fb149c14e6ca8ec2c`.

**Workbench is an existing application.** Do not run `cognate create` to scaffold it. Edit `.sea/interaction/interaction-model.sea`, map explicit bindings in `domain/index.ts`, then implement and test the corresponding journey. All framework APIs are imported from published `@godspeedai/cognate-*` packages at version 0.2.0, never a monorepo checkout.

The upstream skill's CLI guidance may describe old create-source behavior. For this app, the committed `package.json`, source imports and installed SDK API are authoritative. Check the current published CLI before giving new-project scaffolding instructions.

Keep the three required skills together. Verify upstream changes deliberately; do not silently update semantics or project identity.

## UI continuity, accessibility, and responsiveness (`UX-10`, `UX-11`, `UX-16`)

When extending Workbench surfaces (such as `src/ui/experts/standing/*`):
- **Single design system:** reuse shared `--cg-*` tokens from `src/ui/app.css`; never define parallel `[data-theme=...]` roots or import competing UI/CSS frameworks. Guarded by `test/design-system-continuity.test.ts`.
- **Unconditional `axe-core` and reduced motion:** `test/support/a11y.ts` runs `axe-core` unconditionally (reporting all `serious`/`critical` violations) alongside built-in contrast/ARIA/focus checks and `assertReducedMotion()` across every changed screen in both light and dark themes at wide and narrow viewports.
- **Pure keyboard-only journeys:** drive keyboard E2E tests strictly via keyboard events (`Tab`/`Shift+Tab`/`Arrow*`/`Home`/`End`/`Enter`/`Escape`), with zero `.focus()` or `.click()` shortcuts.
- **Visual baselines & responsiveness:** compare screen geometry/theme signatures against committed baselines (`test/fixtures/standing-visual-baseline.json`), enforce strict `< 100 ms` p95 typing/switching under load and delayed unrelated routes, and verify idle network traffic stays bounded to standing poll cycles (`<= 8` RPCs in 8s at `NEAR_MS = 4s`) with zero unrelated idle requests.
