import "../../index.css";

import { ProjectId, ThreadId } from "@synara/contracts";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { ProviderHandoffDetails } from "./TimelineWorkEntryRow";
import { DISCLOSURE_TRANSITION_MS } from "../../lib/disclosureMotion";

const projectId = ProjectId.makeUnsafe("project-handoff-browser");
const threadId = ThreadId.makeUnsafe("thread-handoff-browser");

const info = {
  activityId: "handoff-browser-activity",
  status: "completed" as const,
  sourceProvider: "codex" as const,
  sourceModel: "gpt-5.5",
  targetProvider: "claudeAgent" as const,
  targetModel: "claude-sonnet-4-6",
  sourceModelSelection: { provider: "codex" as const, model: "gpt-5.5" },
  targetModelSelection: { provider: "claudeAgent" as const, model: "claude-sonnet-4-6" },
  contextText: "Transferred context",
  failureDetail: null,
};

const response = (packet: unknown) => ({
  project: {},
  chat: {},
  packet,
});

describe("ProviderHandoffDetails", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refreshes from pending to the exact saved provider input", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      return new Response(
        JSON.stringify(
          calls < 2
            ? response(null)
            : response({
                packet: { packetId: "packet-1", omissions: {} },
                dispatchInput: { threadId, input: "EXACT_SAVED_PROVIDER_INPUT" },
              }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const screen = await render(
      <ProviderHandoffDetails info={info} projectId={projectId} threadId={threadId} />,
    );
    try {
      await expect.element(page.getByText(/pending/i)).toBeVisible();
      await vi.waitFor(
        () => expect(document.body.textContent).toContain("EXACT_SAVED_PROVIDER_INPUT"),
        {
          timeout: 3000,
        },
      );
      await page.getByRole("button", { name: "Exact provider input" }).click();
      await expect.element(page.getByText(/EXACT_SAVED_PROVIDER_INPUT/)).toBeVisible();
      await new Promise((resolve) => window.setTimeout(resolve, DISCLOSURE_TRANSITION_MS + 50));
      await page.screenshot({ path: "artifacts/provider-handoff-details.png" });
    } finally {
      await screen.unmount();
    }
  });
});
