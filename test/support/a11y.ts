// What a screen reader, a keyboard or weak eyes would trip over in one part of a page, worked out in the browser itself: names,
// labels, roles, headings, ids, and the contrast of every piece of text against what is really painted behind it. axe-core runs
// unconditionally on every check (using AXE_CORE when overridden, otherwise the installed axe-core devDependency).
import { createRequire } from "node:module";
import type { Page } from "playwright-core";

const require = createRequire(import.meta.url);
const defaultAxePath = (): string => require.resolve("axe-core/axe.min.js");

let cachedAxeSource: string | null = null;
async function axeSource(): Promise<string> {
  if (process.env.AXE_CORE) return Bun.file(process.env.AXE_CORE).text();
  if (cachedAxeSource === null) cachedAxeSource = await Bun.file(defaultAxePath()).text();
  return cachedAxeSource;
}

export async function faults(page: Page, root: string): Promise<string[]> {
  const own = await page.evaluate((selector) => {
    const top = document.querySelector<HTMLElement>(selector), out: string[] = [];
    if (!top) return [`There is no ${selector}`];
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1;
    const pen = canvas.getContext("2d", { willReadFrequently: true })!;
    type Colour = readonly [number, number, number, number];
    const read = (css: string): Colour => { pen.clearRect(0, 0, 1, 1); pen.fillStyle = css; pen.fillRect(0, 0, 1, 1); const d = pen.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
    const over = (a: Colour, b: Colour): Colour => [a[0] * a[3] + b[0] * (1 - a[3]), a[1] * a[3] + b[1] * (1 - a[3]), a[2] * a[3] + b[2] * (1 - a[3]), 1];
    const behind = (el: Element | null): Colour => { if (!el) return [255, 255, 255, 1]; const c = read(getComputedStyle(el).backgroundColor); return c[3] >= 0.999 ? c : over(c, behind(el.parentElement)); };
    const part = (v: number): number => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    const light = (c: Colour): number => 0.2126 * part(c[0]) + 0.7152 * part(c[1]) + 0.0722 * part(c[2]);
    const where = (el: Element): string => `<${el.tagName.toLowerCase()}${typeof el.className === "string" && el.className ? ` class="${el.className}"` : ""}> ${(el.textContent ?? "").trim().slice(0, 50)}`;
    const named = (el: Element): boolean => !!(el.getAttribute("aria-label")?.trim() || el.getAttribute("aria-labelledby")?.split(/\s+/).some((id) => document.getElementById(id)?.textContent?.trim()) || [...((el as HTMLInputElement).labels ?? [])].some((l) => l.textContent?.trim()) || (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.textContent?.trim()));
    let level = 0;
    for (const el of top.querySelectorAll<HTMLElement>("*")) {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const acts = el.matches("button, a[href], input, textarea, select, summary, [role=button]");
      if (acts && !named(el)) out.push(`No name: ${where(el)}`);
      if (acts && el.closest('[aria-hidden="true"]')) out.push(`Hidden from readers but can be reached: ${where(el)}`);
      if (acts && el.parentElement?.closest("button, a[href]")) out.push(`One control inside another: ${where(el)}`);
      for (const at of ["aria-describedby", "aria-controls", "aria-labelledby"]) for (const id of el.getAttribute(at)?.split(/\s+/) ?? []) if (!document.getElementById(id)) out.push(`${at} names nothing (${id}): ${where(el)}`);
      if (el.id && document.querySelectorAll(`[id="${CSS.escape(el.id)}"]`).length > 1) out.push(`Two parts share the id ${el.id}`);
      if (/^H[1-6]$/.test(el.tagName)) { const n = Number(el.tagName[1]); if (level && n > level + 1) out.push(`A heading of level ${n} after ${level}: ${where(el)}`); level = n; }
      if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY) && el.tabIndex < 0 && !el.querySelector("button, a[href], input, textarea, summary, [tabindex]")) out.push(`Scrolls, but not with the keyboard: ${where(el)}`);
      const says = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim());
      if (!says || el.closest(":disabled, [aria-disabled=true]")) continue;
      const style = getComputedStyle(el), back = behind(el), raw = read(style.color);
      let through = 1; for (let up: Element | null = el; up; up = up.parentElement) through *= Number(getComputedStyle(up).opacity);
      const a = light(over([raw[0], raw[1], raw[2], raw[3] * through], back)), b = light(back), ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), size = parseFloat(style.fontSize);
      if (ratio < (size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5)) out.push(`Contrast ${ratio.toFixed(2)}: ${where(el)}`);
    }
    if (document.documentElement.scrollWidth > innerWidth) out.push(`The page is ${document.documentElement.scrollWidth - innerWidth}px wider than the window`);
    return out;
  }, root);
  const src = await axeSource();
  await page.evaluate((code) => {
    if (!(window as unknown as { axe?: unknown }).axe) (0, eval)(code);
  }, src);
  const axe = await page.evaluate(async (selector) => {
    const run = (window as unknown as { axe: { run: (at: string, o: object) => Promise<{ violations: { id: string; impact: string; nodes: { html: string; failureSummary: string }[] }[] }> } }).axe.run;
    return (await run(selector, { resultTypes: ["violations"] })).violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `axe ${v.id}: ${v.nodes[0]!.html.slice(0, 160)} ${v.nodes[0]!.failureSummary.slice(0, 200)}`);
  }, root);
  return [...own, ...axe];
}

/** Verifies reduced-motion preference is active and no visible element under `root` animates or transitions beyond 10ms. */
export async function assertReducedMotion(page: Page, root: string): Promise<string[]> {
  return page.evaluate((selector) => {
    const out: string[] = [];
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      out.push("prefers-reduced-motion: reduce media feature is not active");
    }
    const top = document.querySelector<HTMLElement>(selector);
    if (!top) return [...out, `There is no ${selector}`];
    const running = top.getAnimations({ subtree: true });
    if (running.length > 0) {
      out.push(`Found ${running.length} active animation(s) under ${selector}`);
    }
    const toSeconds = (token: string): number => {
      const t = token.trim();
      if (t.endsWith("ms")) return parseFloat(t) / 1000;
      if (t.endsWith("s")) return parseFloat(t);
      return 0;
    };
    const maxSec = (list: string): number => Math.max(0, ...list.split(",").map(toSeconds).filter((n) => Number.isFinite(n)));
    const checkStyle = (label: string, cs: CSSStyleDeclaration): void => {
      const transMax = maxSec(cs.transitionDuration);
      if (transMax > 0.01) {
        out.push(`Transition duration ${cs.transitionDuration} > 0.01s on ${label}`);
      }
      const animMax = maxSec(cs.animationDuration);
      if (cs.animationName !== "none" && animMax > 0.01) {
        out.push(`Animation ${cs.animationName} (${cs.animationDuration}) > 0.01s on ${label}`);
      }
    };
    for (const el of [top, ...top.querySelectorAll<HTMLElement>("*")]) {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const tag = `<${el.tagName.toLowerCase()}>`;
      checkStyle(tag, getComputedStyle(el));
      for (const pseudo of ["::before", "::after"] as const) {
        const ps = getComputedStyle(el, pseudo);
        if (ps.content && ps.content !== "none" && ps.content !== "normal" && ps.content !== '""' && ps.content !== "''") {
          checkStyle(`${tag}${pseudo}`, ps);
        }
      }
    }
    return out;
  }, root);
}
