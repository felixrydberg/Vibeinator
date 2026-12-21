import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  delimiter,
  join,
  relative as relativePath,
  resolve as resolvePath,
} from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getProviderUsage, probeProvider, runProvider, validateProviderModel } from "./index.ts";
import { spawnProcessSync } from "../../../../packages/shared/src/processRuntime.ts";
import type { ProviderId, ProviderEvent } from "../../../../packages/contracts/src/providerCli.ts";

const temporaryDirectories: string[] = [];
const PROVIDER_SESSION = "123e4567-e89b-42d3-a456-426614174000";
const ANTIGRAVITY_SESSION = "ag-conversation-1";
const SECRET = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456";

function safeTextPartId(provider: "codex" | "claude", itemId: string): string {
  return `${provider}:${createHash("sha256").update(itemId).digest("hex").slice(0, 20)}`;
}

interface FakeProviderOptions {
  readonly frames?: readonly unknown[];
  readonly bundledModelsOutput?: string;
  readonly bundledModelsExitCode?: number;
  readonly usageOutput?: string;
  readonly turnUsage?: Record<string, number>;
  readonly versionDelayMs?: number;
  readonly versionOverride?: string;
}

async function createFakeProvider(
  provider: ProviderId,
  options: FakeProviderOptions = {},
): Promise<{ readonly cwd: string; readonly executable: string }> {
  const cwd = await mkdtemp(join(tmpdir(), "commander-provider-"));
  temporaryDirectories.push(cwd);
  const scriptPath = join(cwd, "fake-provider.mjs");
  const source = `
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const fixtureDirectory = dirname(fileURLToPath(import.meta.url));
const provider = ${JSON.stringify(provider)};
const options = ${JSON.stringify(options)};
const args = process.argv.slice(2);
if (!args.includes("--version") && args[0] !== "login" && args[0] !== "auth" && args[0] !== "models" && args[0] !== "usage" && args[0] !== "debug") {
  writeFileSync(join(fixtureDirectory, "argv.json"), JSON.stringify(args));
}
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const emitSession = (sessionId) => {
  if (provider === "codex") emit({ type: "thread.started", thread_id: sessionId });
  if (provider === "claude") emit({ type: "system", subtype: "init", session_id: sessionId });
  if (provider === "antigravity") emit({ event: "init", conversation_id: sessionId });
};
const terminalFrame = (status) => {
  if (provider === "codex") return status === "success" ? { type: "turn.completed" } : { type: "turn.failed" };
  if (provider === "claude") return { type: "result", subtype: status === "success" ? "success" : "error_during_execution" };
  return { event: "result", result: { status: status === "success" ? "SUCCESS" : "ERROR" } };
};
const emitTerminal = (status) => emit(terminalFrame(status));
const expectedSession = provider === "codex" ? "${PROVIDER_SESSION}" : provider === "claude" ? "claude-session-1" : "${ANTIGRAVITY_SESSION}";
const readInput = async () => {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  writeFileSync(join(fixtureDirectory, "prompt.txt"), input);
  return input;
};
if (provider==="codex" && args[0]==="app-server") {
  const {createInterface}=await import("node:readline");
  let step=0;
  for await (const line of createInterface({input:process.stdin})) {
    const packet=JSON.parse(line);
    if(packet.method!==["initialize","initialized","account/rateLimits/read"][step++]) process.exit(1);
    if(step===1) emit({id:packet.id,result:{userAgent:"fake"}});
    if(step===3) {
      emit({method:"account/rateLimits/updated",params:{}});
      emit({id:packet.id,result:JSON.parse(options.usageOutput)});
    }
  }
  if(step!==3) process.exit(1);
} else if(provider==="claude" && args.includes("/usage")){
  if (!args.includes("--safe-mode") || !args.includes("--no-session-persistence") ||
    !args.includes("--strict-mcp-config") || args[args.indexOf("--tools")+1]!=="" || args.includes("--resume")) process.exit(2);
  emit({type:"assistant",usage_report:JSON.parse(options.usageOutput),message:{content:"${SECRET}"}});
  emitTerminal("success");
} else if (args.includes("--version")) {
  const version = options.versionOverride ? options.versionOverride : provider === "codex" ? "codex 0.159.0\\n" : provider === "claude" ? "2.1.285\\n" : "agy 1.5.22\\n";
  if (options.versionDelayMs) setTimeout(() => process.stdout.write(version), options.versionDelayMs);
  else process.stdout.write(version);
} else if (provider === "codex" && args[0] === "login") {
  process.stdout.write("Logged in using ChatGPT\\n");
} else if (provider === "claude" && args[0] === "auth") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", access_token: "${SECRET}" }));
} else if (provider === "antigravity" && args[0] === "login") {
  process.stdout.write("Signed in\\n");
} else if (provider === "antigravity" && args[0] === "models") {
  process.stdout.write("Model\\n gemini-4-neon-high Gemini 4 Neon\\n gemini-4-carbon-medium Gemini 4 Carbon\\n");
} else if (provider === "codex" && args[0] === "debug" && args[1] === "models" && args[2] === "--bundled") {
  if (options.bundledModelsExitCode !== undefined) process.exit(options.bundledModelsExitCode);
  process.stdout.write(options.bundledModelsOutput ?? JSON.stringify({ models: [
    { slug: "gpt-6-astra", visibility: "list" },
    { slug: "gpt-6-code", visibility: "list" },
    { slug: "hidden-model", visibility: "hide" },
    { slug: "bad model", visibility: "list" },
    { slug: "gpt-6-astra", visibility: "list" },
  ] }));
} else if (provider === "antigravity" && args[0] === "usage") {
  process.stdout.write(options.usageOutput ?? JSON.stringify({ quotas: [{ model: "gemini-4-neon-high", usedPercent: 37, resetsAt: "2026-12-15T12:00:00Z", access_token: "${SECRET}" }] }));
} else if (args.includes("close-stdin")) {
  process.stdin.destroy();
  if (provider === "codex") emit({ type: "thread.started", thread_id: "${PROVIDER_SESSION}" });
  if (provider === "claude") emit({ type: "system", subtype: "init", session_id: "claude-session-1" });
  if (provider === "antigravity") emit({ event: "init", conversation_id: "${ANTIGRAVITY_SESSION}" });
  if (provider === "codex") emit({ type: "turn.completed" });
  if (provider === "claude") emit({ type: "result", subtype: "success" });
  if (provider === "antigravity") emit({ event: "result", result: { status: "SUCCESS" } });
} else {
  const input = await readInput();
  if (options.frames) {
    emitSession(expectedSession);
    for (const frame of options.frames) emit(frame);
    emitTerminal("success");
  } else if (input.includes("hang")) {
    if (provider === "codex") emit({ type: "thread.started", thread_id: "${PROVIDER_SESSION}" });
    if (provider === "claude") emit({ type: "system", subtype: "init", session_id: "claude-session-1" });
    if (provider === "antigravity") emit({ event: "init", conversation_id: "${ANTIGRAVITY_SESSION}" });
    setTimeout(() => process.exit(0), 8000);
    setInterval(() => {}, 1000);
  } else if (input.includes("nonzero-without-result")) {
    process.exit(2);
  } else if (input.includes("mismatched-session")) {
    if (provider === "codex") emit({ type: "thread.started", thread_id: "223e4567-e89b-42d3-a456-426614174000" });
    if (provider === "claude") emit({ type: "system", subtype: "init", session_id: "other-session" });
    if (provider === "antigravity") emit({ event: "init", conversation_id: "other-conversation" });
    if (provider === "codex") emit({ type: "turn.completed" });
    if (provider === "claude") emit({ type: "result", subtype: "success" });
    if (provider === "antigravity") emit({ event: "result", result: { status: "SUCCESS" } });
  } else if (input.includes("malformed-json")) {
    emitSession(expectedSession);
    process.stdout.write("{malformed json}\\n" + JSON.stringify(terminalFrame("success")) + "\\n");
  } else if (input.includes("contradictory-terminals")) {
    emitSession(expectedSession);
    emitTerminal("error");
    emitTerminal("success");
  } else if (input.includes("contradictory-session")) {
    emitSession(expectedSession);
    emitSession("foreign-session");
    emitTerminal("success");
  } else if (input.includes("invalid-session")) {
    emitSession("bad/session id");
    emitTerminal("success");
  } else if (input.includes("missing-terminal")) {
    emitSession(expectedSession);
  } else if (provider === "claude" && input.includes("generic-rate-error")) {
    emitSession(expectedSession);
    emit({ type: "error", error: { type: "rate_limit_error", message: "transient" } });
  } else if (input.includes("quota-error")) {
    emitSession(expectedSession);
    if (provider === "codex") {
      emit({ type: "error", error: { type: "usage_limit_reached", code: "spend_limit_reached" } });
      emit({ type: "turn.failed", error: { type: "usage_limit_reached", code: "spend_limit_reached" } });
    } else if (provider === "claude") {
      emit({
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", rateLimitType: "five_hour" },
      });
      emit({ type: "result", subtype: "error_during_execution" });
    } else {
      process.stderr.write('AGY_ERROR: {"status":"ERROR","code":"RESOURCE_EXHAUSTED","retryable":false}\\n');
      emit({ event: "result", result: { status: "ERROR", error: "ignored" } });
    }
  } else if (provider === "claude" && input.includes("multi-assistant")) {
    emitSession(expectedSession);
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg-1" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "First message" } } });
    emit({ type: "assistant", message: { id: "msg-1", content: [{ type: "text", text: "First message" }] } });
    emit({ type: "assistant", message: { id: "msg-2", content: [{ type: "text", text: "Second message" }] } });
    emit({ type: "assistant", message: { id: "msg-2", content: [{ type: "text", text: "Second message" }] } });
    emitTerminal("success");
  } else if (provider === "codex") {
    emit({ type: "thread.started", thread_id: "${PROVIDER_SESSION}" });
    emit({ type: "item.started", item: { id: "tool-1", type: "command_execution", command: "echo ${SECRET}" } });
    emit({ type: "item.completed", item: { id: "tool-1", type: "command_execution", command: "echo ${SECRET}" } });
    emit({ type: "item.completed", item: { id: "message-1", type: "agent_message", text: "  Hello  ${SECRET}  \\n bye\\t" } });
    emit({ type: "turn.completed", usage: { input_tokens: 8, output_tokens: 2, access_token: "${SECRET}" } });
  } else if (provider === "claude") {
    emit({ type: "system", subtype: "init", session_id: "claude-session-1" });
    emit({ type: "auth_exchange", access_token: "${SECRET}" });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "  Hello  ${SECRET}  \\n bye\\t" } } });
    emit({ type: "assistant", message: { content: [{ type: "text", text: "  Hello  ${SECRET}  \\n bye\\t" }] } });
    emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "Bash", input: { command: "echo ${SECRET}" } } } });
    emit({ type: "result", subtype: "success", usage: options.turnUsage ?? { input_tokens: 8, output_tokens: 2, access_token: "${SECRET}" } });
  } else {
    emit({ event: "init", conversation_id: "${ANTIGRAVITY_SESSION}" });
    emit({ event: "auth_exchange", access_token: "${SECRET}" });
    emit({ event: "step_update", step_update: { state: "ACTIVE", step_type: "agent_response", text_delta: "  Hello  ${SECRET}  \\n bye\\t" } });
    emit({ event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: "echo ${SECRET}" } } });
    emit({ event: "result", result: { status: "SUCCESS", usage: { input_tokens: 8, output_tokens: 2, access_token: "${SECRET}" } } });
  }
}
`;
  await writeFile(scriptPath, `#!/usr/bin/env node\n${source}`, "utf8");
  if (process.platform !== "win32") await chmod(scriptPath, 0o755);
  if (process.platform === "win32") {
    const executable = join(cwd, "fake-provider.cmd");
    const quotedNode = `"${process.execPath.replaceAll('"', '""')}"`;
    await writeFile(
      executable,
      `@echo off\r\n${quotedNode} "%~dp0fake-provider.mjs" %*\r\n`,
      "utf8",
    );
    return { cwd, executable };
  }
  return { cwd, executable: scriptPath };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Commander provider adapters", () => {
  async function readAgents(provider: ProviderId, frames: readonly unknown[]) {
    const fake = await createFakeProvider(provider, { frames });
    const events: ProviderEvent[] = [];
    const result = await runProvider({
      ...fake,
      provider,
      prompt: "delegate",
      signal: new AbortController().signal,
      onEvent: (event) => {
        events.push(event);
      },
    });
    expect(result.outcome).toBe("completed");
    expect(
      events.filter((event) => event.type === "text_delta").map((event) => event.text),
    ).toEqual(["parent"]);
    expect(events.filter((event) => event.type === "result")).toEqual([
      { type: "result", status: "success" },
    ]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(JSON.stringify(events)).not.toContain("private");
    return events.filter((event) => event.type === "subagent").map((event) => event.agent);
  }

  it("reads Codex receiver threads once across repeated agent snapshots", async () => {
    const call = {
      type: "collab_tool_call",
      id: "start",
      tool: "spawn_agent",
      sender_thread_id: PROVIDER_SESSION,
      receiver_thread_ids: ["a"],
      prompt: "Review",
      agents_states: { a: { status: "running" } },
    };
    const wait = {
      ...call,
      id: "wait",
      tool: "wait",
      prompt: null,
      receiver_thread_ids: ["a", "b"],
      agents_states: {
        a: { status: "completed", message: "Reviewed " + SECRET },
        b: { status: "errored", message: "private" },
      },
    };
    expect(
      await readAgents("codex", [
        { type: "item.started", item: call },
        { type: "item.completed", item: call },
        { type: "item.completed", item: wait },
        { type: "item.completed", item: wait },
        { type: "item.completed", item: { type: "agent_message", text: "parent" } },
      ]),
    ).toEqual([
      { id: "a", state: "started" },
      { id: "a", state: "message", role: "user", text: "Review" },
      { id: "a", state: "message", role: "assistant", text: "Reviewed [redacted]" },
      { id: "a", state: "completed" },
      { id: "b", state: "failed" },
    ]);
  });

  it("keeps Claude subagent messages separate from parent text, usage and terminal state", async () => {
    const tool = {
      type: "tool_use",
      id: "toolu_1",
      name: "Agent",
      input: { subagent_type: "Explore", prompt: "private" },
    };
    const child = { parent_tool_use_id: tool.id };
    const answer = {
      ...child,
      type: "assistant",
      message: {
        id: "msg-2",
        content: [
          { type: "thinking", thinking: "private" },
          { type: "text", text: "Done " + SECRET },
        ],
      },
    };
    expect(
      await readAgents("claude", [
        {
          type: "stream_event",
          event: { type: "content_block_start", content_block: { ...tool, input: {} } },
        },
        { type: "assistant", message: { id: "msg-1", content: [tool] } },
        { ...child, type: "user", message: { content: "Review" } },
        {
          ...child,
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "private" } },
        },
        answer,
        answer,
        { ...child, type: "result", subtype: "error", usage: { input_tokens: 999 } },
        {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: tool.id, content: "private" }] },
        },
        {
          type: "assistant",
          message: { id: "msg-3", content: [{ type: "text", text: "parent" }] },
        },
      ]),
    ).toEqual([
      { id: tool.id, state: "started", name: "Explore" },
      { id: tool.id, state: "message", role: "user", text: "Review" },
      { id: tool.id, state: "message", role: "assistant", text: "Done [redacted]" },
      { id: tool.id, state: "completed" },
    ]);
  });

  it("waits for the background Claude task notification after a successful launch", async () => {
    const id = "toolu_bg";
    const tool = { type: "tool_use", id, name: "Task", input: { run_in_background: true } };
    const task = { type: "system", tool_use_id: id };
    expect(
      await readAgents("claude", [
        { type: "assistant", message: { id: "msg-1", content: [tool] } },
        { ...task, subtype: "task_started", task_type: "local_agent" },
        {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: id, content: "private" }] },
        },
        { ...task, subtype: "task_notification", status: "failed" },
        {
          type: "assistant",
          message: { id: "msg-2", content: [{ type: "text", text: "parent" }] },
        },
      ]),
    ).toEqual([
      { id, state: "started" },
      { id, state: "failed" },
    ]);
  });

  it("ignores Antigravity subagent metadata while streaming the parent reply", async () => {
    const subagent_info = {
      subagents: [
        {
          conversation_id: "one",
          type_name: "Explore",
          log_uri: "private",
          workspace_uris: ["private"],
        },
        { conversation_id: "two", role: "Review" },
        { conversation_id: SECRET },
      ],
    };
    expect(
      await readAgents("antigravity", [
        { event: "step_update", step_update: { state: "ACTIVE", subagent_info } },
        { event: "step_update", step_update: { state: "DONE", subagent_info } },
        {
          event: "step_update",
          step_update: { step_type: "agent_response", text_delta: "parent" },
        },
      ]),
    ).toEqual([]);
  });

  it.each(["codex", "claude", "antigravity"] as const)(
    "probes, streams, resumes, and records safe %s evidence",
    async (provider) => {
      const fake = await createFakeProvider(provider);
      const probe = await probeProvider(provider, fake.executable);
      expect(probe).toMatchObject({ installed: true, authentication: "authenticated" });
      expect(probe.capabilities.resume).toBe(true);
      expect(probe.capabilities.usage).toBe(true);
      expect(JSON.stringify(probe)).not.toContain(SECRET);
      expect(probe.models).toEqual(
        provider === "antigravity"
          ? ["gemini-4-neon-high", "gemini-4-carbon-medium"]
          : provider === "codex"
            ? ["gpt-6-astra", "gpt-6-code"]
            : [],
      );
      if (provider === "codex") {
        expect(validateProviderModel("codex", "gpt-6-custom", probe.models)).toBe(true);
      }

      const events: ProviderEvent[] = [];
      const model =
        provider === "codex"
          ? "gpt-6-astra"
          : provider === "claude"
            ? "sonnet"
            : "gemini-4-neon-high";
      const reasoningEffort = provider === "antigravity" ? undefined : "high";
      const result = await runProvider({
        provider,
        executable: fake.executable,
        cwd: fake.cwd,
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        sessionId:
          provider === "claude"
            ? "claude-session-1"
            : provider === "antigravity"
              ? ANTIGRAVITY_SESSION
              : PROVIDER_SESSION,
        prompt: "continue safely",
        signal: new AbortController().signal,
        onEvent: (event) => {
          events.push(event);
        },
      });

      expect(result).toMatchObject({ outcome: "completed", evidence: "provider_result" });
      expect(result.sessionId).toBe(
        provider === "claude"
          ? "claude-session-1"
          : provider === "antigravity"
            ? ANTIGRAVITY_SESSION
            : PROVIDER_SESSION,
      );
      expect(events.some((event) => event.type === "tool")).toBe(true);
      expect(events.some((event) => event.type === "result" && event.status === "success")).toBe(
        true,
      );
      expect(
        events.some((event) => event.type === "result" && event.usage?.inputTokens === 8),
      ).toBe(true);
      expect(events[0]).toEqual({ type: "status", status: "starting" });
      expect(
        events.findIndex((event) => event.type === "status" && event.status === "running"),
      ).toBeGreaterThan(events.findIndex((event) => event.type === "session"));
      const textEvents = events.filter((event) => event.type === "text_delta");
      expect(textEvents).toEqual([
        {
          type: "text_delta",
          text: "  Hello  [redacted]  \n bye\t",
          ...(provider === "codex"
            ? { partId: safeTextPartId("codex", "message-1") }
            : provider === "claude"
              ? { partId: safeTextPartId("claude", "claude-message-0") }
              : {}),
        },
      ]);
      expect(JSON.stringify(events)).not.toContain(SECRET);
      expect(JSON.stringify(events)).not.toContain("access_token");

      const argv = JSON.parse(await readFile(join(fake.cwd, "argv.json"), "utf8")) as string[];
      expect(argv).toContain(
        provider === "codex" ? "resume" : provider === "claude" ? "--resume" : "--conversation",
      );
      expect(argv).not.toContain("--dangerously-skip-permissions");
      if (provider === "codex") {
        expect(argv).toEqual(
          expect.arrayContaining([
            "--sandbox",
            "read-only",
            "--model",
            model,
            "--config",
            'model_reasoning_effort="high"',
          ]),
        );
      } else if (provider === "claude") {
        expect(argv).toEqual(
          expect.arrayContaining([
            "--permission-mode",
            "plan",
            "--model",
            model,
            "--effort",
            "high",
          ]),
        );
      } else {
        expect(argv).toEqual(expect.arrayContaining(["--mode", "plan", "--model", model]));
      }
      expect(argv).toContain(
        provider === "claude"
          ? "claude-session-1"
          : provider === "antigravity"
            ? ANTIGRAVITY_SESSION
            : PROVIDER_SESSION,
      );
    },
  );

  it("does not classify Claude's generic rate_limit_error as terminal quota exhaustion", async () => {
    const fake = await createFakeProvider("claude");
    const result = await runProvider({
      provider: "claude",
      executable: fake.executable,
      cwd: fake.cwd,
      prompt: "generic-rate-error",
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });
    expect(result).toMatchObject({ outcome: "failed", evidence: "provider_result" });
    expect(result.quotaExhausted).toBeUndefined();
  });

  it.each(["codex", "claude", "antigravity"] as const)(
    "marks only documented structured %s quota errors",
    async (provider) => {
      const fake = await createFakeProvider(provider);
      const result = await runProvider({
        provider,
        executable: fake.executable,
        cwd: fake.cwd,
        prompt: "quota-error",
        signal: new AbortController().signal,
        onEvent: () => undefined,
      });
      expect(result).toMatchObject({
        outcome: "failed",
        evidence: "provider_result",
        quotaExhausted: true,
      });
    },
  );

  it("forces workflow planning into read-only provider modes", async () => {
    const fake = await createFakeProvider("antigravity");
    const result = await runProvider({
      provider: "antigravity",
      executable: fake.executable,
      cwd: fake.cwd,
      permissionProfile: "workspace-write",
      workflowReadOnly: true,
      prompt: "safe plan",
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });
    expect(result.outcome).toBe("completed");
    const argv = JSON.parse(await readFile(join(fake.cwd, "argv.json"), "utf8")) as string[];
    expect(argv).toEqual(expect.arrayContaining(["--mode", "plan"]));
    expect(argv).not.toContain("accept-edits");
  });

  it("reads Codex RPC buckets and credits without duplicating the compatibility view", async () => {
    const primary = { usedPercent: 1, windowDurationMins: 300, resetsAt: 1900000000 };
    const fake = await createFakeProvider("codex", {
      usageOutput: JSON.stringify({
        accountId: SECRET,
        rateLimits: { primary, credits: { balance: "12.5" } },
        rateLimitsByLimitId: {
          codex: { primary, secondary: { usedPercent: 78, windowDurationMins: 10080 } },
          other: { limitName: "Other model", primary: { usedPercent: 80, windowDurationMins: 60 } },
        },
      }),
    });
    const usage = await getProviderUsage("codex", fake.executable);
    expect(usage.windows).toEqual([
      { label: "5h", usedPercent: 1, resetsAt: new Date(1900000000000).toISOString() },
      { label: "Weekly", usedPercent: 78 },
      { label: "Other model · 1h", usedPercent: 80 },
      { label: "Credits", remaining: 12.5 },
    ]);
    expect(JSON.stringify(usage)).not.toContain(SECRET);
  });
  it("includes Claude cache reads and writes in chat input once", async () => {
    const fake = await createFakeProvider("claude", {
      turnUsage: {
        input_tokens: 4,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 5,
        output_tokens: 8,
      },
    });
    const events: ProviderEvent[] = [];
    await runProvider({
      provider: "claude",
      executable: fake.executable,
      cwd: fake.cwd,
      prompt: "count",
      signal: new AbortController().signal,
      onEvent: (event) => {
        events.push(event);
      },
    });
    expect(events).toContainEqual({
      type: "result",
      status: "success",
      usage: { inputTokens: 29, outputTokens: 8, cachedInputTokens: 20 },
    });
  });
  it("reads Claude plan limits without resuming a task or retaining session data", async () => {
    const fake = await createFakeProvider("claude", {
      usageOutput: JSON.stringify({
        session: { private: SECRET },
        rate_limits: {
          limits: [
            { kind: "session", percent: 0, resets_at: "2030-01-02T03:04:05Z" },
            {
              kind: "weekly_scoped",
              group: "weekly",
              scope: { model: { display_name: "Sonnet" } },
              percent: 42,
            },
          ],
        },
      }),
    });
    const usage = await getProviderUsage("claude", fake.executable);
    expect(usage.windows).toEqual([
      { label: "Session", usedPercent: 0, resetsAt: "2030-01-02T03:04:05.000Z" },
      { label: "Weekly · Sonnet", usedPercent: 42 },
    ]);
    expect(JSON.stringify(usage)).not.toContain(SECRET);
  });
  it.each(["antigravity", "claude"] as const)(
    "skips usage commands on older %s versions",
    async (provider) => {
      const fake = await createFakeProvider(provider, {
        versionOverride: "1.3.2",
        usageOutput: JSON.stringify({ quotas: [{ usedPercent: 4 }] }),
      });
      expect(await getProviderUsage(provider, fake.executable)).toMatchObject({
        supported: false,
        message: expect.stringMatching(/version/),
      });
      await expect(readFile(join(fake.cwd, "argv.json"))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
  it("reads agy command data without treating token counts as quota", async () => {
    const fake = await createFakeProvider("antigravity", {
      usageOutput: JSON.stringify({
        status: "SUCCESS",
        usage: { input_tokens: 0 },
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini",
                buckets: [
                  {
                    id: "gemini-5h",
                    window: "5h",
                    remaining_fraction: 0.01,
                    reset_time: "2030-03-01T10:00:00Z",
                  },
                  { id: "gemini-weekly", window: "weekly", remaining_amount: 0 },
                  { id: "disabled", window: "unused", disabled: true, remaining_fraction: 1 },
                ],
              },
            ],
          },
        },
      }),
    });
    expect((await getProviderUsage("antigravity", fake.executable)).windows).toMatchObject([
      { label: "Gemini · 5h", usedPercent: 99, resetsAt: "2030-03-01T10:00:00.000Z" },
      { label: "Gemini · weekly", remaining: 0 },
    ]);
  });
  it("supports grouped Antigravity fractions, counts and percentage points", async () => {
    const fake = await createFakeProvider("antigravity", {
      usageOutput: JSON.stringify({
        groups: [
          {
            displayName: "Gemini",
            buckets: [
              { displayName: "Weekly", remainingFraction: 0.75, resetTime: "2030-02-01T10:00:00Z" },
              { displayName: "Session", remainingCount: 1, limit: 10 },
              { displayName: "Next", remainingPercent: 1 },
            ],
          },
        ],
      }),
    });
    expect((await getProviderUsage("antigravity", fake.executable)).windows).toMatchObject([
      { label: "Gemini · Weekly", usedPercent: 25, resetsAt: "2030-02-01T10:00:00.000Z" },
      { label: "Gemini · Session", remaining: 1, limit: 10, usedPercent: 90 },
      { label: "Gemini · Next", usedPercent: 99 },
    ]);
  });
  it("shows a countdown and reopens the CLI cache after the configured executable fails", async () => {
    const fake = await createFakeProvider("antigravity", {
      usageOutput: JSON.stringify({
        limits: [
          {
            label: "Weekly",
            remainingPercent: 64,
            resetsAt: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      }),
    });
    const home = await mkdtemp(join(tmpdir(), "usage-home-"));
    temporaryDirectories.push(home);
    const cli = (...args: string[]) => {
      const result = spawnProcessSync(
        process.execPath,
        [join(import.meta.dirname, "..", "bin.ts"), "provider", ...args],
        { env: { ...process.env, VIBEINATOR_HOME: home }, encoding: "utf8", timeout: 10000 },
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    cli("configure", "antigravity", "--executable", fake.executable);
    const first = cli("usage", "antigravity");
    expect(first).toContain("64% left");
    expect(first).toContain("Resets in");
    await writeFile(join(fake.cwd, "fake-provider.mjs"), "process.exit(1)");
    const cached = JSON.parse(cli("usage", "antigravity", "--json")).value.usage;
    expect(cached.source).toBe("cached");
    expect(cached.windows[0].resetInSeconds).toBeGreaterThan(0);
    expect(
      JSON.parse(cli("usage", "antigravity", "--refresh", "--json")).value.usage,
    ).toMatchObject({
      source: "stale",
      observedAt: cached.observedAt,
      windows: [{ remainingPercent: 64 }],
    });
  }, 15000);
  it("loads Antigravity quota without retaining unrelated response fields", async () => {
    const fake = await createFakeProvider("antigravity");
    const usage = await getProviderUsage("antigravity", fake.executable);

    expect(usage).toMatchObject({
      supported: true,
      windows: [{ label: "gemini-4-neon-high", usedPercent: 37 }],
    });
    expect(JSON.stringify(usage)).not.toContain(SECRET);
  });

  it.each(["not-json", JSON.stringify({ quotas: [{ model: "missing metrics" }] })])(
    "ignores malformed Antigravity usage payloads (%s)",
    async (usageOutput) => {
      const fake = await createFakeProvider("antigravity", { usageOutput });
      const usage = await getProviderUsage("antigravity", fake.executable);

      expect(usage).toMatchObject({ supported: false, windows: [] });
    },
  );

  it("keeps configured relative executable paths anchored to the same file for probe and launch", async () => {
    const fake = await createFakeProvider("codex");
    const relativeExecutable = relativePath(process.cwd(), fake.executable);
    const probe = await probeProvider("codex", relativeExecutable);

    expect(probe).toMatchObject({ installed: true, executable: resolvePath(relativeExecutable) });
    const result = await runProvider({
      provider: "codex",
      executable: relativeExecutable,
      cwd: fake.cwd,
      prompt: "anchored executable",
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });

    expect(result).toMatchObject({ outcome: "completed", evidence: "provider_result" });
  });

  it("does not search the project directory for a bare configured executable", async () => {
    const fake = await createFakeProvider("codex");
    const originalPath = process.env.PATH;
    process.env.PATH = [fake.cwd, originalPath].filter(Boolean).join(delimiter);
    try {
      const result = await runProvider({
        provider: "codex",
        executable: basename(fake.executable),
        cwd: fake.cwd,
        prompt: "must not use a project-local CLI",
        signal: new AbortController().signal,
        onEvent: () => undefined,
      });
      expect(result).toMatchObject({ outcome: "failed", evidence: "spawn_error" });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it("keeps probes asynchronous while a CLI responds slowly", async () => {
    const fake = await createFakeProvider("codex", { versionDelayMs: 120 });
    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 10);
    const probe = await probeProvider("codex", fake.executable);
    clearTimeout(timer);

    expect(probe.installed).toBe(true);
    expect(timerFired).toBe(true);
  });

  it("ignores an unsupported Codex bundled model catalog", async () => {
    const fake = await createFakeProvider("codex", { bundledModelsExitCode: 2 });
    const probe = await probeProvider("codex", fake.executable);

    expect(probe.installed).toBe(true);
    expect(probe.models).toEqual([]);
  });

  it("publishes Claude model family aliases without restricting custom model IDs", async () => {
    const fake = await createFakeProvider("claude");
    const probe = await probeProvider("claude", fake.executable);

    expect(probe.models).toEqual([]);
    expect(probe.capabilities.modelAliases).toEqual([
      { id: "opus", label: "Opus" },
      { id: "sonnet", label: "Sonnet" },
      { id: "fable", label: "Fable" },
      { id: "haiku", label: "Haiku" },
    ]);
    expect(validateProviderModel("claude", "opus", probe.models)).toBe(true);
    expect(validateProviderModel("claude", "claude-opus-5-5", probe.models)).toBe(true);
  });

  it("reads a bounded Codex catalog larger than the normal probe output limit", async () => {
    const bundledModelsOutput = JSON.stringify({
      models: [{ slug: "gpt-6-astra", visibility: "list" }],
      metadata: "x".repeat(600_000),
    });
    const fake = await createFakeProvider("codex", { bundledModelsOutput });
    const probe = await probeProvider("codex", fake.executable);

    expect(probe.models).toEqual(["gpt-6-astra"]);
  });

  it.each(["codex", "claude", "antigravity"] as const)(
    "does not accept %s malformed or contradictory terminal output as completion",
    async (provider) => {
      const fake = await createFakeProvider(provider);
      for (const prompt of [
        "malformed-json",
        "contradictory-terminals",
        "contradictory-session",
        "invalid-session",
        "missing-terminal",
      ]) {
        const events: ProviderEvent[] = [];
        const result = await runProvider({
          provider,
          executable: fake.executable,
          cwd: fake.cwd,
          prompt,
          signal: new AbortController().signal,
          onEvent: (event) => {
            events.push(event);
          },
        });

        expect(result.outcome, `${provider} ${prompt}`).not.toBe("completed");
        expect(
          events.some((event) => event.type === "result" && event.status === "success"),
          `${provider} ${prompt}`,
        ).toBe(false);
      }
    },
  );

  it("deduplicates Claude assistant snapshots per message and keeps later messages", async () => {
    const fake = await createFakeProvider("claude");
    const events: ProviderEvent[] = [];
    const result = await runProvider({
      provider: "claude",
      executable: fake.executable,
      cwd: fake.cwd,
      prompt: "multi-assistant",
      signal: new AbortController().signal,
      onEvent: (event) => {
        events.push(event);
      },
    });

    expect(result.outcome).toBe("completed");
    expect(events.filter((event) => event.type === "text_delta")).toEqual([
      {
        type: "text_delta",
        text: "First message",
        partId: safeTextPartId("claude", "msg-1"),
      },
      {
        type: "text_delta",
        text: "Second message",
        partId: safeTextPartId("claude", "msg-2"),
      },
    ]);
  });

  it("never exposes Antigravity's broad approval bypass", async () => {
    const fake = await createFakeProvider("antigravity");
    await expect(
      runProvider({
        provider: "antigravity",
        executable: fake.executable,
        cwd: fake.cwd,
        fullAccess: true,
        prompt: "one approved send",
        signal: new AbortController().signal,
        onEvent: () => undefined,
      }),
    ).rejects.toThrow(/Full access/u);
    expect((await probeProvider("antigravity", fake.executable)).capabilities.fullAccess).toBe(
      false,
    );
  });

  it("returns uncertain unless a cancelled process tree and child close are observed", async () => {
    const fake = await createFakeProvider("antigravity");
    const controller = new AbortController();
    let cancelled = false;
    const result = await runProvider({
      provider: "antigravity",
      executable: fake.executable,
      cwd: fake.cwd,
      prompt: "hang until cancellation",
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === "session" && !cancelled) {
          cancelled = true;
          setTimeout(() => controller.abort(), 50);
        }
      },
    });

    expect(cancelled).toBe(true);
    expect(result).toMatchObject({ outcome: "cancelled", evidence: "signal" });
  });

  it("rejects flag-shaped model values and forbids full access on other providers", async () => {
    expect(validateProviderModel("codex", "--dangerously-skip-permissions")).toBe(false);
    const fake = await createFakeProvider("codex");
    await expect(
      runProvider({
        provider: "codex",
        executable: fake.executable,
        cwd: fake.cwd,
        model: "--dangerously-skip-permissions",
        prompt: "safe",
        signal: new AbortController().signal,
        onEvent: () => undefined,
      }),
    ).rejects.toThrow(/model/u);
    await expect(
      runProvider({
        provider: "codex",
        executable: fake.executable,
        cwd: fake.cwd,
        fullAccess: true,
        prompt: "safe",
        signal: new AbortController().signal,
        onEvent: () => undefined,
      }),
    ).rejects.toThrow(/Full access/u);
  });

  it.each(["codex", "claude", "antigravity"] as const)(
    "keeps %s resume uncertain when its native session does not match",
    async (provider) => {
      const fake = await createFakeProvider(provider);
      const result = await runProvider({
        provider,
        executable: fake.executable,
        cwd: fake.cwd,
        sessionId:
          provider === "claude"
            ? "claude-session-1"
            : provider === "antigravity"
              ? ANTIGRAVITY_SESSION
              : PROVIDER_SESSION,
        prompt: "mismatched-session",
        signal: new AbortController().signal,
        onEvent: () => undefined,
      });
      expect(result).toMatchObject({ outcome: "uncertain" });
    },
  );

  it("keeps nonzero exit without a terminal record uncertain", async () => {
    const fake = await createFakeProvider("codex");
    const result = await runProvider({
      provider: "codex",
      executable: fake.executable,
      cwd: fake.cwd,
      prompt: "nonzero-without-result",
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });
    expect(result).toMatchObject({ outcome: "uncertain", evidence: "process_exit", exitCode: 2 });
  });

  it("keeps input delivery uncertain after a provider closes stdin", async () => {
    const fake = await createFakeProvider("codex");
    const result = await runProvider({
      provider: "codex",
      executable: fake.executable,
      cwd: fake.cwd,
      model: "close-stdin",
      prompt: "x".repeat(180_000),
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });
    expect(result).toMatchObject({ outcome: "uncertain", evidence: "process_exit" });
    expect(result.message).toMatch(/prompt delivery was confirmed/u);
  });
});
