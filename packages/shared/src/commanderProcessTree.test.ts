import { once } from "node:events";
import { spawnProcess } from "./processRuntime.ts";
import { inspectProcess, terminateOwnedProcessTree } from "./commanderProcessTree.ts";
import { describe, expect, it } from "vitest";

describe("terminateOwnedProcessTree", () => {
  it("treats only ESRCH as proof that a process is dead", () => {
    expect(inspectProcess(42, () => undefined)).toBe("alive");
    expect(
      inspectProcess(42, () => {
        throw Object.assign(new Error("missing"), { code: "ESRCH" });
      }),
    ).toBe("dead");
    expect(
      inspectProcess(42, () => {
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      }),
    ).toBe("unknown");
    expect(inspectProcess(1)).toBe("unknown");
  });

  it("proves an owned child tree has exited after cancellation", async () => {
    const child = spawnProcess(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 8000)"],
      {
        stdio: "ignore",
        ownProcessGroup: true,
      },
    );
    await once(child, "spawn");
    const closePromise = once(child, "close");

    const result = await terminateOwnedProcessTree(child, { termGraceMs: 200, killWaitMs: 1_000 });
    await closePromise;

    expect(result).toMatchObject({ signalSent: true, treeExited: true });
  });

  it("does not signal a process that has no owned PID", async () => {
    const child = spawnProcess(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
      ownProcessGroup: true,
    });
    await once(child, "spawn");
    await once(child, "close");

    await expect(terminateOwnedProcessTree(child)).resolves.toEqual({
      signalSent: false,
      treeExited: false,
      escalated: false,
    });
  });
});
