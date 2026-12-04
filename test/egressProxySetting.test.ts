import { expect, test } from "bun:test";
test("direct model routing ignores an inherited proxy", async () => {
  let targetHits = 0; let proxyHits = 0;
  const target = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => { targetHits++; return Response.json({ source: "target" }); } });
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { proxyHits++; return Response.json({ source: "proxy" }); } });
  try {
    const script = `const u=process.argv[1]; const m=await import(process.argv[2]); console.log((await (await fetch(u)).json()).source); console.log((await m.directModelRequest(u,{"content-type":"application/json"},"{}",1024,new AbortController().signal)).source);`;
    const proc = Bun.spawn([process.execPath, "-e", script, `http://127.0.0.2:${target.port}/`, new URL("../src/capabilities/containedEgress.ts", import.meta.url).pathname], { env: { PATH: process.env.PATH!, HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, http_proxy: `http://127.0.0.1:${proxy.port}`, NO_PROXY: "", no_proxy: "" }, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(output.trim().split("\n")).toEqual(["proxy", "target"]);
    expect(proxyHits).toBe(1); expect(targetHits).toBe(1);
  } finally { proxy.stop(true); target.stop(true); }
});

test("direct model routing refuses redirects without contacting the redirected destination", async () => {
  const { directModelRequest } = await import("../src/capabilities/containedEgress.ts");
  let destinationHits = 0;
  const destination = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { destinationHits++; return Response.json({}); } });
  const redirect = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${destination.port}/` } }) });
  try {
    await expect(directModelRequest(`http://127.0.0.1:${redirect.port}/`, {}, "{}", 1024, new AbortController().signal)).rejects.toThrow();
    expect(destinationHits).toBe(0);
  } finally { redirect.stop(true); destination.stop(true); }
});
