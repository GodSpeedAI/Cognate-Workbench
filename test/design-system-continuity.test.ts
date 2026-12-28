// Design-system continuity and UX-16 gate checks across experts/standing UI and test harness.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const COMPETING_FRAMEWORKS = /from\s+["'](@mui|antd|@chakra-ui|tailwindcss|bootstrap|styled-components)(?:\/|["'])/;
const PARALLEL_THEME_ROOT = /\[data-theme\s*=/;

function walk(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(full);
  }
  return out;
}

function checkContinuity(files: { path: string; content: string }[]): string[] {
  const problems: string[] = [];
  for (const f of files) {
    if (COMPETING_FRAMEWORKS.test(f.content)) {
      problems.push(`${f.path}: imports competing UI/CSS framework`);
    }
    if (f.path.endsWith(".css") && f.path !== "src/ui/app.css" && PARALLEL_THEME_ROOT.test(f.content)) {
      problems.push(`${f.path}: defines parallel [data-theme=...] root outside src/ui/app.css`);
    }
  }
  return problems;
}

describe("design-system continuity (UX-16)", () => {
  test("experts and standing UI reuse shared tokens without a second design system", () => {
    const uiFiles = walk(join(ROOT, "src/ui/experts"), [".css", ".ts", ".tsx"]).map((full) => ({
      path: relative(ROOT, full).replace(/\\/g, "/"),
      content: readFileSync(full, "utf8"),
    }));
    expect(uiFiles.length).toBeGreaterThan(0);
    expect(checkContinuity(uiFiles)).toEqual([]);

    for (const css of ["src/ui/experts/experts.css", "src/ui/experts/arrangement.css"]) {
      const text = readFileSync(join(ROOT, css), "utf8");
      const tokenRefs = text.match(/var\(--cg-[a-z0-9-]+\)/g) ?? [];
      expect(tokenRefs.length, `${css} must reference shared --cg-* tokens`).toBeGreaterThan(5);
    }
  });

  test("planted parallel theme root or competing framework import is rejected", () => {
    const problems = checkContinuity([
      { path: "src/ui/experts/rogue.css", content: '[data-theme="dark"] { --alt-bg: #111; }' },
      { path: "src/ui/experts/Rogue.tsx", content: 'import { Button } from "@mui/material";' },
    ]);
    expect(problems).toEqual([
      "src/ui/experts/rogue.css: defines parallel [data-theme=...] root outside src/ui/app.css",
      "src/ui/experts/Rogue.tsx: imports competing UI/CSS framework",
    ]);
  });

  test("a11y helper unconditionally runs axe-core and E2E covers all standing screens", () => {
    const a11y = readFileSync(join(ROOT, "test/support/a11y.ts"), "utf8");
    expect(a11y).not.toMatch(/if\s*\(\s*!process\.env\.AXE_CORE\s*\)\s*return/);
    expect(a11y).toContain("axe-core/axe.min.js");
    expect(a11y).toContain("export async function assertReducedMotion");

    const e2e = readFileSync(join(ROOT, "test/E2E-standing.test.ts"), "utf8");
    for (const screen of ['"list"', '"need"', '"duty"', '"proposed"', '"new"']) {
      expect(e2e, `E2E-standing.test.ts must cover ${screen}`).toContain(screen);
    }
    expect(e2e).toContain("assertReducedMotion");
    expect(e2e).toContain("standing-visual-baseline.json");
  });
});
