// The loopback Host/Origin guard, shared by the Workbench server (`src/server.ts`) and the
// outer safe-mode diagnostics shell (`src/workbench/outerSafeMode.ts`) so both enforce exactly
// the same rule. `src/server.ts` re-exports `loopbackRefusal` for its existing importers.

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The server binds loopback only, but a browser page whose name DNS-rebinds to 127.0.0.1 is
 *  same-origin with it, and the UI bundle carries the operator session. The Host header (and
 *  Origin, when a browser sends one) is the only signal of that, so any non-loopback name is
 *  refused before routing. Ports are not compared, so local port forwards keep working. */
export function loopbackRefusal(headers: Headers): { status: number; reason: string } | undefined {
  const hostname = (value: string): string | undefined => {
    try { return new URL(value).hostname.toLowerCase(); } catch { return undefined; }
  };
  const host = headers.get("host");
  const h = host === null ? undefined : hostname(`http://${host}`);
  if (h === undefined || !LOOPBACK_HOSTNAMES.has(h)) return { status: 421, reason: "misdirected request: non-loopback Host" };
  const origin = headers.get("origin");
  if (origin !== null) {
    const o = hostname(origin);
    if (o === undefined || !LOOPBACK_HOSTNAMES.has(o)) return { status: 403, reason: "forbidden: non-loopback Origin" };
  }
  return undefined;
}
