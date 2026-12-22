// One JSON value per line over the relay socket, with a write queue for partial socket writes.
// Host side only; shim.ts inside the sandbox has its own copy because it is mounted as a single file.
export interface FrameSocket { write(data: Uint8Array): number }

export function frameWriter(socket: FrameSocket, maxQueuedBytes: number, overflow: () => void) {
  const queue: Buffer[] = [];
  let queued = 0;
  const flush = (): void => {
    while (queue.length) {
      const head = queue[0]!;
      const n = Math.max(socket.write(head), 0);
      queued -= n;
      if (n < head.length) { queue[0] = head.subarray(n); return; }
      queue.shift();
    }
  };
  return {
    drain: flush,
    send(value: unknown): void {
      const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
      queued += bytes.length;
      if (queued > maxQueuedBytes) { overflow(); return; }
      queue.push(bytes);
      if (queue.length === 1) flush();
    },
  };
}
