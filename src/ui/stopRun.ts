/** Stops a run for the person. While an answer streams in quickly the runtime can fail to get a word in; asking again is
 *  safe, because a run is cancelled once. */
export async function stopRun(client: { cancelRun(runId: string, reason: string): Promise<unknown> }, runId: string): Promise<void> {
  for (let left = 5; ; left--) {
    try { await client.cancelRun(runId, "user-cancelled"); return; } catch (error) {
      if (!left || !/too much contention/.test(error instanceof Error ? error.message : "")) throw error;
      await new Promise((next) => setTimeout(next, 100));
    }
  }
}
