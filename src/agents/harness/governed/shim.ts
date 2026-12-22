// Runs INSIDE the sandbox. It serves an OpenAI-compatible endpoint on the sandbox's own loopback and
// carries each request over the inherited descriptor to the host, then starts the CLI. Nothing here is
// trusted: the host validates every frame, so this file is transport only.
const fd = Number(process.env.SEA_EGRESS_FD);
type Pending = { status: (status: number, type: string) => void; data: (chunk: Uint8Array) => void; end: (error?: string) => void };
const pending = new Map<string, Pending>();
const queue: Buffer[] = [];
let socket: { write(data: Uint8Array): number };
const flush = (): void => {
  while (queue.length) {
    const head = queue[0]!;
    const n = Math.max(socket.write(head), 0);
    if (n < head.length) { queue[0] = head.subarray(n); return; }
    queue.shift();
  }
};
const send = (value: unknown): void => { queue.push(Buffer.from(`${JSON.stringify(value)}\n`)); if (queue.length === 1) flush(); };

let buffered = "";
const decoder = new TextDecoder();
socket = await (Bun.connect as unknown as (options: unknown) => Promise<typeof socket>)({
  fd,
  socket: {
    data(_socket: unknown, bytes: Buffer) {
      buffered += decoder.decode(bytes, { stream: true });
      for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
        const frame = JSON.parse(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        const call = pending.get(frame.id);
        if (!call) continue;
        if (frame.status !== undefined) call.status(frame.status, frame.type);
        if (frame.data !== undefined) call.data(Buffer.from(frame.data, "base64"));
        if (frame.end) { pending.delete(frame.id); call.end(frame.error); }
      }
    },
    drain: () => flush(),
    close: () => process.exit(70),
    error: () => process.exit(70),
  },
});

let next = 0;
Bun.serve({
  hostname: "127.0.0.1",
  port: 8099,
  idleTimeout: 0,
  maxRequestBodySize: 8 * 1024 * 1024,
  async fetch(request) {
    const url = new URL(request.url);
    const body = Buffer.from(await request.arrayBuffer()).toString("base64");
    const id = String(++next);
    return new Promise<Response>((resolve) => {
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; }, cancel: () => { pending.delete(id); send({ id, cancel: true }); } });
      pending.set(id, {
        status: (status, type) => resolve(new Response(stream, { status, headers: { "content-type": type } })),
        data: (chunk) => controller.enqueue(chunk),
        end: (error) => { if (error) controller.error(new Error(error)); else controller.close(); },
      });
      send({ id, method: request.method, path: url.pathname, body });
    });
  },
});

const child = Bun.spawn(process.argv.slice(2), { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
export {};
