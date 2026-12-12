// #141 S6/R4: the public base path the Workbench is mounted under by Horizon's authenticated
// `/workbench` proxy. The server is configured with it (COGNATE_PUBLIC_BASE_PATH, parsed by
// `parsePublicBasePath` in src/server.ts) and the generated browser entry hands it here once,
// exactly like the boot token. It changes only the URLs the browser emits — asset refs via the
// server-rendered document, the Connect transport base in the entry, and the panel websocket
// URLs below. WB itself keeps serving root paths on loopback (the proxy strips the prefix
// before forwarding) and keeps its loopback Host/Origin guards unchanged.
//
// Unset (direct loopback boot) the value is "" and every helper returns byte-identical URLs to
// the pre-#141 behaviour. This module never trusts the value as authority: it is presentation
// routing for the operator's own browser, handed by the server that issued this boot.
let basePath = "";

export function setPublicBasePath(value: string): void {
  basePath = value;
}

export function publicBasePath(): string {
  return basePath;
}

/** Prefix an origin-relative Workbench path (`/terminal/stream`, `/app.js`, ...) for the
 *  public mount. `path` must start with `/`. Unset base returns `path` unchanged. */
export function prefixedPath(path: string): string {
  return `${basePath}${path}`;
}

/** The websocket URL for a panel stream path under the current origin + public base path.
 *  `origin` is injectable only so tests can pin the string without a browser `location`. */
export function wsStreamUrl(path: string, origin: string = location.origin): string {
  return `${origin.replace(/^http/, "ws")}${prefixedPath(path)}`;
}
