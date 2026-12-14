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

const response = (packet: unknown, packetStatus?: "pending" | "available" | "unavailable") => ({
  project: {},
  chat: {},
  packet,
  ...(packetStatus === undefined ? {} : { packetStatus }),
});

describe("ProviderHandoffDetails", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refreshes from pending to the exact saved provider input", async () => {
    let calls = 0;
    let packetReady = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      return new Response(
        JSON.stringify(
          !packetReady
            ? response(null, "pending")
            : response({
                packet: { packetId: "packet-1", omissions: {} },
                prepared: { contextText: "PREPARED_HANDOFF_PACKET" },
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
      await expect.element(page.getByRole("status").getByText(/pending/i)).toBeVisible();
      packetReady = true;
      await new Promise((resolve) => window.setTimeout(resolve, 1100));
      expect(document.body.textContent).toContain("EXACT_SAVED_PROVIDER_INPUT");
      expect(calls).toBe(2);
      await page.getByRole("button", { name: "Exact provider input" }).click();
      await expect.element(page.getByText(/EXACT_SAVED_PROVIDER_INPUT/)).toBeVisible();
      await expect.element(page.getByText(/PREPARED_HANDOFF_PACKET/)).toBeVisible();
      const callsAfterPacket = calls;
      await new Promise((resolve) => window.setTimeout(resolve, DISCLOSURE_TRANSITION_MS + 50));
      expect(calls).toBe(callsAfterPacket);
      await page.screenshot({ path: "artifacts/provider-handoff-details.png" });
    } finally {
      await screen.unmount();
    }
  });

  it("stops polling when the packet is unavailable", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      return new Response(JSON.stringify(response(null, "unavailable")), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const screen = await render(
      <ProviderHandoffDetails info={info} projectId={projectId} threadId={threadId} />,
    );
    try {
      await expect.element(page.getByRole("status").getByText(/unavailable/i)).toBeVisible();
      expect(calls).toBe(1);
      await new Promise((resolve) => window.setTimeout(resolve, 1100));
      expect(calls).toBe(1);
    } finally {
      await screen.unmount();
    }
  });
});
