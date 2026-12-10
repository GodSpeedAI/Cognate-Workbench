// The governed-event warning a focus proposal raises is shown salient by the shared trusted
// renderer (#219): legacy material is adapted to the /2 envelope by the host wrapper, and the
// provenance source arrives as a render-time label. Focus never moves; the warning only makes
// the attempt visible.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SharedSurface } from "../src/ui/SharedSurface.tsx";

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
  test("renders salient through the shared renderer + legacy adapter, with provenance as a label", () => {
    const html = renderToStaticMarkup(<SharedSurface surface={warning} />);
    expect(html).toContain("agent proposed evidence:6");
    expect(html).toContain("The proposal was recorded.");
    expect(html).toContain("ui.focus.proposal");
    expect(html).toContain("Warning");
  });
});
