// The governed-event warning a focus proposal raises is shown salient (a live-region status) by the
// one closed surface renderer. Focus never moves; the warning only makes the attempt visible.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SurfaceView } from "../src/ui/CognitiveFrame.tsx";

const warning = {
  id: "ui:focus-proposal:evidence:6",
  title: "Focus unchanged",
  intent: "monitor",
  purpose: "agent proposed focusing evidence:6; the operator's focus is unchanged.",
  lifetime: "session",
  provenance: { source: "ui.focus.proposal" },
  blocks: [{ type: "callout", tone: "warn", title: "Focus unchanged — agent proposed evidence:6", text: "Only your own selection moves focus. The proposal was recorded." }],
};

describe("focus-proposal warning surface", () => {
  test("renders as a salient live-region status with the warn tone", () => {
    const html = renderToStaticMarkup(<SurfaceView surface={warning} />);
    expect(html).toContain('role="status"');
    expect(html).toContain("cf-tone-warn");
    expect(html).toContain("Focus unchanged");
    expect(html).toContain("The proposal was recorded.");
  });
});
