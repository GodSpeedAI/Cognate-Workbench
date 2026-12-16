import { HarnessDetector } from "../src/agents/harness/detect.ts";
const detector = new HarnessDetector();
const result = await detector.list();
await Promise.all(
  result.harnesses
    .filter((h) => h.installed)
    .map(async (h) => {
      const models = await detector.models(h.id);
      console.log(h.id, models.length, models.includes("openrouter/openrouter/free") ? "free router available" : "");
    }),
);
