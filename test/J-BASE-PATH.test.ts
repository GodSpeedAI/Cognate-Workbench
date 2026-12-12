// #141 S6 / R4: public base-path support. When the Workbench is configured with a public base
// path (the Horizon `/workbench` mount), the URLs it EMITS — entry asset refs, the Connect
// transport base, and the terminal/browser websocket URLs — carry the prefix, because a browser
// reaches the Workbench only through Horizon's prefix-stripping proxy. The Workbench itself
// still serves root paths (the proxy strips before forwarding) and still binds loopback only.
// Unset (direct loopback) the emitted URLs are byte-identical to the pre-#141 behaviour.
//
// The proxy below is a fake seam standing in for Horizon Lane B's declared contract: strip the
// `/workbench` prefix, forward to the loopback Workbench (Host rewritten by construction, no
// Origin added by a server-side fetch), and pass headers through. Horizon injects the workshop
// key server-side instead of forwarding a browser bearer; that injection is Horizon's leg and
// is NOT_RUN here (it needs Lane B merged) — WB's own authentication is unchanged either way.
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { LOCAL_OPERATOR, indexHtml, parsePublicBasePath, BROWSER_ENTRY_TEMPLATE } from "../src/server.ts";
import { publicBasePath, prefixedPath, setPublicBasePath, wsStreamUrl } from "../src/ui/publicBasePath.ts";
import { bootApp, withTempHome } from "./helpers.ts";

afterEach(() => setPublicBasePath(""));

describe("parsePublicBasePath", () => {
  test("unset, empty and root all mean no prefix", () => {
    expect(parsePublicBasePath(undefined)).toBe("");
    expect(parsePublicBasePath("")).toBe("");
    expect(parsePublicBasePath("/")).toBe("");
  });

  test("a configured prefix is kept, one trailing slash is normalized away", () => {
    expect(parsePublicBasePath("/workbench")).toBe("/workbench");
    expect(parsePublicBasePath("/workbench/")).toBe("/workbench");
    expect(parsePublicBasePath("/deep/nested-wb_1.2~x")).toBe("/deep/nested-wb_1.2~x");
  });

  test("malformed values refuse loudly instead of emitting broken URLs", () => {
    for (const bad of ["workbench", "//workbench", "/work bench", "/wb?x=1", "/wb#frag", "/wb\\x", "/wb//y", "/../wb", "/./wb", "/wb%2fx"]) {
      expect(() => parsePublicBasePath(bad), bad).toThrow("COGNATE_PUBLIC_BASE_PATH");
    }
  });
});

describe("indexHtml asset refs", () => {
  test("unset is byte-identical to the historical root refs", () => {
    const html = indexHtml();
    expect(html).toContain('href="/astryx.css"');
    expect(html).toContain('href="/theme.css"');
    expect(html).toContain('href="/app.css"');
    expect(html).toContain('src="/app.js"');
    expect(html).not.toContain("/workbench/");
  });

  test("configured, every ref carries the prefix exactly once", () => {
    const html = indexHtml("/workbench");
    expect(html).toContain('href="/workbench/astryx.css"');
    expect(html).toContain('href="/workbench/theme.css"');
    expect(html).toContain('href="/workbench/app.css"');
    expect(html).toContain('src="/workbench/app.js"');
    expect(html).not.toContain('href="/astryx.css"');
    expect(html).not.toContain('src="/app.js"');
  });
});

describe("browser entry template transport base", () => {
  const caller = { tenant: "local", actorId: "operator" };

  test("unset: transport is origin-rooted exactly as before, base setter is a no-op empty", () => {
    const entry = BROWSER_ENTRY_TEMPLATE(caller, "wbs1.test");
    expect(entry).toContain('connectTransport(window.location.origin + "")');
    expect(entry).toContain('setPublicBasePath("")');
  });

  test("configured: transport and panels share the prefix", () => {
    const entry = BROWSER_ENTRY_TEMPLATE(caller, "wbs1.test", "", "/workbench");
    expect(entry).toContain('connectTransport(window.location.origin + "/workbench")');
    expect(entry).toContain('setPublicBasePath("/workbench")');
  });
});

describe("panel URL helpers", () => {
  test("unset: ws URLs are the historical root paths byte-identically", () => {
    expect(wsStreamUrl("/terminal/stream?session=s1", "http://127.0.0.1:3180")).toBe("ws://127.0.0.1:3180/terminal/stream?session=s1");
    expect(prefixedPath("/app.js")).toBe("/app.js");
  });

  test("configured: ws and path URLs carry the prefix", () => {
    setPublicBasePath("/workbench");
    expect(publicBasePath()).toBe("/workbench");
    expect(wsStreamUrl("/browser/stream?session=s2", "https://tailnet.example")).toBe("wss://tailnet.example/workbench/browser/stream?session=s2");
    expect(prefixedPath("/terminal/stream")).toBe("/workbench/terminal/stream");
  });
});

/** The fake Horizon stand-in: strip `/workbench`, forward everything else unchanged. */
function fakeStripProxy(workbenchUrl: string) {
  interface ProxyData { target: string; client?: WebSocket; pending: (string | Buffer)[] }
  const proxy = Bun.serve<ProxyData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname !== "/workbench" && !url.pathname.startsWith("/workbench/")) {
        return new Response("not found", { status: 404 });
      }
      const stripped = url.pathname.slice("/workbench".length) || "/";
      const target = `${workbenchUrl}${stripped}${url.search}`;
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const upgraded = server.upgrade(request, { data: { target: target.replace(/^http/, "ws"), pending: [] } });
        return upgraded ? undefined : new Response("upgrade failed", { status: 500 });
      }
      return fetch(new Request(target, request));
    },
    websocket: {
      open(ws) {
        const data = ws.data as ProxyData;
        const client = new WebSocket(data.target);
        data.client = client;
        client.addEventListener("open", () => {
          for (const message of data.pending.splice(0)) client.send(typeof message === "string" ? message : new Uint8Array(message));
        });
        client.addEventListener("message", (event) => { try { ws.send(event.data as string | ArrayBuffer); } catch { /* gone */ } });
        client.addEventListener("close", () => { try { ws.close(); } catch { /* gone */ } });
        client.addEventListener("error", () => { try { ws.close(1011, "upstream failed"); } catch { /* gone */ } });
      },
      message(ws, message) {
        const data = ws.data as ProxyData;
        const client = data.client;
        if (client && client.readyState === WebSocket.OPEN) client.send(message);
        else data.pending.push(message as string | Buffer);
      },
      close(ws) {
        (ws.data as ProxyData).client?.close();
      },
    },
  });
  return { url: `http://127.0.0.1:${proxy.port}`, stop: () => proxy.stop(true) };
}

describe("J-BASE-PATH: booted Workbench behind a prefix-stripping proxy", () => {
  test("entry, transport and ws all work under /workbench; WB itself still serves root paths", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home, { publicBasePath: "/workbench" });
      const proxy = fakeStripProxy(app.url);
      try {
        expect(app.publicBasePath).toBe("/workbench");

        // Entry document through the proxy: prefixed asset refs.
        const html = await (await fetch(`${proxy.url}/workbench/`)).text();
        expect(html).toContain('href="/workbench/astryx.css"');
        expect(html).toContain('src="/workbench/app.js"');

        // Served bundle: the live (non-placeholder) base path is baked in, and the boot
        // session token still rides the entry (wbs1 internal posture unchanged, R3).
        const bundle = await (await fetch(`${proxy.url}/workbench/app.js`)).text();
        expect(bundle).toContain('"/workbench"');
        expect(bundle).not.toContain("__COGNATE_PUBLIC_BASE_PATH__");
        expect(bundle).toContain("wbs1.");

        // Connect transport rooted at origin+prefix reaches the WB RPC surface through the
        // strip: a real projection read round-trips proxy -> WB.
        const service = createRemoteRuntimeService(connectTransport(`${proxy.url}/workbench`), () => devToken(LOCAL_OPERATOR));
        const rows = (await service.readProjection(LOCAL_OPERATOR, { name: "workbench" })).rows;
        expect(Array.isArray(rows)).toBe(true);
        const proxiedClient = createClient({ service, caller: LOCAL_OPERATOR });
        await proxiedClient.close();

        // Websocket leg: the panel URL shape (prefixed) upgrades through the proxy; WB
        // answers the first-message auth and reports the unknown terminal session dead —
        // exactly the root-path behaviour, reached only via the prefixed URL.
        const dead = await new Promise<string>((resolve, reject) => {
          const ws = new WebSocket(`${proxy.url.replace(/^http/, "ws")}/workbench/terminal/stream?session=no-such-session`);
          const timer = setTimeout(() => reject(new Error("timed out waiting for the terminal ws dead notice")), 10_000);
          ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "auth", token: devToken(LOCAL_OPERATOR) })));
          ws.addEventListener("message", (event) => {
            clearTimeout(timer);
            const text = String(event.data);
            ws.close();
            resolve(text);
          });
          ws.addEventListener("error", () => {
            clearTimeout(timer);
            reject(new Error("terminal ws through the strip proxy errored"));
          });
        });
        expect(dead).toContain('"type":"dead"');
      } finally {
        proxy.stop();
        await app.stop();
        await client.close();
      }
    });
  });

  test("unset boot: emitted URLs are the historical root shapes byte-identically", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        expect(app.publicBasePath).toBe("");
        const html = await (await fetch(`${app.url}/`)).text();
        expect(html).toContain('href="/astryx.css"');
        expect(html).toContain('src="/app.js"');
        expect(html).not.toContain("/workbench/");
        const bundle = await (await fetch(`${app.url}/app.js`)).text();
        expect(bundle).not.toContain('"/workbench"');
        expect(bundle).toContain("wbs1.");
      } finally {
        await app.stop();
        await client.close();
      }
    });
  });
});
