import type { Page } from "playwright";
import { LOCAL_OPERATOR } from "../../src/server.ts";

interface App { readonly runtime: { readonly service: { readProjection(actor: never, input: never): Promise<{ readonly rows: ReadonlyArray<{ readonly value: unknown }> }> } } }

/** Waits for the text that ends a turn. If it does not come, the error says what the page shows and what the server
 *  recorded, so that one failure tells a turn that never went on from one the page did not show. */
export async function turnShown(app: App, page: Page, text: string, nth = 0, timeout = 20_000): Promise<void> {
  const failure = await page.getByText(text).nth(nth).waitFor({ timeout }).then(() => undefined, (error: unknown) => error);
  if (failure === undefined) return;
  const shown = await page.locator("body").innerText().catch((error: unknown) => String(error));
  const box = await page.locator("textarea").first().inputValue({ timeout: 1_000 }).catch(() => "(no box)");
  const sessions = await app.runtime.service.readProjection(LOCAL_OPERATOR as never, { name: "sessions" } as never).then((r) => JSON.stringify(r.rows.map((row) => row.value)), String);
  throw new Error(`"${text}" #${nth} was not shown: ${String(failure).split("\n")[0]}\nthe box has ${JSON.stringify(box)}\nthe page ends with: ${shown.replace(/\s+/g, " ").slice(-900)}\nthe server's sessions: ${sessions.slice(0, 1_500)}`);
}
