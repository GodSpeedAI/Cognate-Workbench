import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bundleBrowser } from "../src/ui/bundle.ts";

test("the browser bundle carries React's production build", async () => {
  const dir = await mkdtemp(join(import.meta.dir, "..", ".generated-bundle-"));
  try {
    const entry = join(dir, "entry.tsx");
    await writeFile(entry, `import { createRoot } from "react-dom/client";\ncreateRoot(document.body).render(<p>hello</p>);\n`);
    const js = await bundleBrowser(entry);
    expect(js).toContain("hello");
    expect(js).not.toContain("jsxDEV");
    expect(js).not.toContain("Each child in a list");
  } finally {
    await Bun.$`rm -rf ${dir}`.quiet();
  }
});
