import { putNotebook, notebookId, type Owner } from "@godspeedai/cognate-ui-astryx/notebooks";
import type { DurableStore } from "@godspeedai/cognate-events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string | URL): string => readFileSync(path, "utf8");

/** Puts the Harbour Walk source file in the sample folder, and its notebook and a UX Atlas in the store. What is already there is kept. */
export async function seedBooks(store: DurableStore, owner: Owner, folder: string, atlas: string): Promise<void> {
  const book = read(new URL("./fixtures/harbour-walk.json", import.meta.url));
  const items = (JSON.parse(book) as { items: { highlight?: { name: string; body: string } }[] }).items;
  const source = items.find((item) => item.highlight !== undefined)!.highlight!;
  const file = join(folder, source.name);
  if (!existsSync(file)) writeFileSync(file, source.body, { flag: "wx" });
  if (read(file) !== source.body) throw Error("The preview source has been edited. Keeping your file.");
  const missing = async (name: string) => !(await store.getRecord("cognate-composition-v1", notebookId(owner, name)));
  if (await missing("Notebook")) await putNotebook(store, owner, "Notebook", book, 0);
  // The atlas is what composition.mjs saved; without one the rest of the sample is still seeded.
  if ((await missing("UX Atlas")) && existsSync(atlas)) await putNotebook(store, owner, "UX Atlas", read(atlas), 0);
}
