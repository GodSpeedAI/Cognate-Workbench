/** The browser bundle of `entry`, the same for a checkout and a package: what is tested is what ships. */
export async function bundleBrowser(entry: string): Promise<string> {
  const build = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
    // Without this React's development build is bundled, which does several times the work for each render.
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!build.success) throw new Error(`bundling ${entry} failed: ${build.logs.map(String).join("; ")}`);
  return build.outputs[0]!.text();
}
