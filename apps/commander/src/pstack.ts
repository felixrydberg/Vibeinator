import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ProviderId } from "../../../packages/contracts/src/providerCli.ts";

export type PstackProbeResult = {
  readonly installed: boolean;
  readonly path: string | null;
};

export function resolveUserHome(explicitHome?: string): string {
  const candidate = explicitHome?.trim() || process.env.COMMANDER_USER_HOME?.trim() || homedir();
  return resolve(candidate);
}

function candidatePathsForProvider(provider: ProviderId, userHome: string): readonly string[] {
  switch (provider) {
    case "antigravity":
      return [
        join(userHome, ".gemini", "config", "plugins", "pstack"),
        join(userHome, ".gemini", "config", "skills", "poteto-mode"),
      ];
    case "claude":
      return [
        join(userHome, ".claude", "plugins", "pstack"),
        join(userHome, ".claude", "plugins", "cache", "pstack"),
        join(userHome, ".claude", "skills", "poteto-mode"),
      ];
    case "codex":
      return [
        join(userHome, ".codex", "skills", "poteto-mode"),
        join(userHome, ".agents", "skills", "poteto-mode"),
      ];
  }
}

export function detectPstackForProvider(
  provider: ProviderId,
  explicitHome?: string,
): PstackProbeResult {
  const userHome = resolveUserHome(explicitHome);
  for (const candidate of candidatePathsForProvider(provider, userHome)) {
    if (existsSync(candidate)) {
      return { installed: true, path: resolve(candidate) };
    }
  }
  return { installed: false, path: null };
}

export function validatePinnedPath(pinnedPath: string | null | undefined): string | null {
  if (pinnedPath === undefined || pinnedPath === null) return null;
  const trimmed = pinnedPath.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.includes("\0") || trimmed.includes("\r") || trimmed.includes("\n")) {
    throw new TypeError("Pinned path contains invalid control characters.");
  }
  if (!isAbsolute(trimmed)) {
    throw new TypeError("Pinned path must be an absolute path.");
  }
  return resolve(trimmed);
}

export function applyPinnedPreamble(
  dispatchText: string,
  pinnedInstruction: string,
  pinnedPath: string | null,
): { dispatchText: string; preamble: string | null; resolvedPath: string | null } {
  const trimmed = pinnedInstruction.trim();
  if (trimmed.length === 0) {
    return { dispatchText, preamble: null, resolvedPath: pinnedPath };
  }
  const preamble = pinnedPath ? trimmed.replaceAll("<pstack>", pinnedPath) : trimmed;
  return {
    dispatchText: `${preamble}\n\n${dispatchText}`,
    preamble,
    resolvedPath: pinnedPath,
  };
}
