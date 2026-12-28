// Design-system continuity and UX-16 gate checks across Workbench src/ui and E2E harness.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const FRAMEWORK_PKG = "(@mui|antd|@chakra-ui|tailwindcss|bootstrap|styled-components)";
const COMPETING_FRAMEWORKS = new RegExp(
  `(?:from\\s+|import\\s+|@import\\s+(?:url\\()?\\s*|require\\(\\s*)["']${FRAMEWORK_PKG}(?:\\/|["'])`,
);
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
  test("src/ui reuses shared tokens without a second design system", () => {
    const uiFiles = walk(join(ROOT, "src/ui"), [".css", ".ts", ".tsx"]).map((full) => ({
      path: relative(ROOT, full).replace(/\\/g, "/"),
      content: readFileSync(full, "utf8"),
    }));
    expect(uiFiles.length).toBeGreaterThan(10);
    expect(checkContinuity(uiFiles)).toEqual([]);

    for (const css of ["src/ui/experts/experts.css", "src/ui/experts/arrangement.css"]) {
      const text = readFileSync(join(ROOT, css), "utf8");
      const tokenRefs = text.match(/var\(--cg-[a-z0-9-]+\)/g) ?? [];
      expect(tokenRefs.length, `${css} must reference shared --cg-* tokens`).toBeGreaterThan(5);
    }
  });

  test("planted parallel theme root and competing JS/CSS import forms are rejected", () => {
    const problems = checkContinuity([
      { path: "src/ui/experts/rogue.css", content: '[data-theme="dark"] { --alt-bg: #111; }' },
      { path: "src/ui/experts/Rogue.tsx", content: 'import { Button } from "@mui/material";' },
      { path: "src/ui/styles/tw.css", content: '@import "tailwindcss";' },
      { path: "src/ui/styles/bs.css", content: '@import url("bootstrap/dist/css/bootstrap.css");' },
      { path: "src/ui/RogueSideEffect.ts", content: 'import "bootstrap/dist/css/bootstrap.css";' },
      { path: "src/ui/RogueReq.ts", content: 'const styled = require("styled-components");' },
    ]);
    expect(problems).toEqual([
      "src/ui/experts/rogue.css: defines parallel [data-theme=...] root outside src/ui/app.css",
      "src/ui/experts/Rogue.tsx: imports competing UI/CSS framework",
      "src/ui/styles/tw.css: imports competing UI/CSS framework",
      "src/ui/styles/bs.css: imports competing UI/CSS framework",
      "src/ui/RogueSideEffect.ts: imports competing UI/CSS framework",
      "src/ui/RogueReq.ts: imports competing UI/CSS framework",
    ]);
  });

  test("E2E standing matrix lists all five named standing views and invokes runtime checks", () => {
    const e2e = readFileSync(join(ROOT, "test/E2E-standing.test.ts"), "utf8");
    for (const entry of ['["list", ', '["need", ', '["duty", ', '["proposed", ', '["new", ']) {
      expect(e2e, `E2E-standing.test.ts screen matrix must include ${entry}`).toContain(entry);
    }
    expect(e2e).toContain("await faults(page, PAGE)");
    expect(e2e).toContain("await assertReducedMotion(page, PAGE)");
    expect(e2e).toContain("compareVisual(sig, baseline[key]!)");
  });
});
