import { useEffect, useState } from "react";
import type { ContextPanelsResponse, ProjectId, ThreadId } from "@synara/contracts";
import { resolveWsHttpUrl } from "~/lib/wsHttpUrl";

export type ContextPanelSnapshot = ContextPanelsResponse["project"];

export function useContextPanels(input: {
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly handoffActivityId?: string;
  readonly enabled: boolean;
}) {
  const [snapshot, setSnapshot] = useState<{ key: string; data: ContextPanelsResponse } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!input.enabled || input.projectId === null || input.threadId === null) {
      setSnapshot(null);
      setError(null);
      setPending(false);
      return;
    }
    const controller = new AbortController();
    const scopeKey = `${input.projectId}:${input.threadId}:${input.handoffActivityId ?? ""}`;
    setSnapshot(null);
    setError(null);
    setPending(Boolean(input.handoffActivityId));
    let requestUrl: string;
    try {
      requestUrl = resolveWsHttpUrl(
        `/api/auth/context-panels?projectId=${encodeURIComponent(input.projectId)}&threadId=${encodeURIComponent(input.threadId)}${input.handoffActivityId ? `&handoffActivityId=${encodeURIComponent(input.handoffActivityId)}` : ""}`,
        { requireBackend: true },
      );
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Context panels unavailable");
      setPending(false);
      return () => controller.abort();
    }
    let loading = false;
    let refresh: number | undefined;
    let packetResolved = false;
    const load = () => {
      if (loading) return;
      loading = true;
      return fetch(requestUrl, { signal: controller.signal, credentials: "include" })
        .then(async (response) => {
          if (!response.ok) throw new Error(`Context panels unavailable (${response.status})`);
          return (await response.json()) as ContextPanelsResponse;
        })
        .then((next) => {
          if (
            controller.signal.aborted ||
            scopeKey !== `${input.projectId}:${input.threadId}:${input.handoffActivityId ?? ""}`
          )
            return;
          setSnapshot({ key: scopeKey, data: next });
          setError(null);
          const hasPacketRequest = Boolean(input.handoffActivityId);
          const packetStatus =
            next.packetStatus ?? (next.packet !== null ? "available" : "unavailable");
          packetResolved = hasPacketRequest && packetStatus !== "pending";
          setPending(hasPacketRequest && packetStatus === "pending");
          if (packetResolved && refresh !== undefined) {
            window.clearInterval(refresh);
            refresh = undefined;
          }
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) {
            setError(cause instanceof Error ? cause.message : "Context panels unavailable");
            setPending(false);
          }
        })
        .finally(() => {
          loading = false;
          if (!controller.signal.aborted && packetResolved) setPending(false);
        });
    };
    void load();
    refresh = window.setInterval(() => {
      if (!controller.signal.aborted) void load();
    }, 1000);
    return () => {
      controller.abort();
      if (refresh !== undefined) window.clearInterval(refresh);
    };
  }, [input.enabled, input.projectId, input.threadId, input.handoffActivityId]);
  const scopeKey = `${input.projectId}:${input.threadId}:${input.handoffActivityId ?? ""}`;
  return { data: snapshot?.key === scopeKey ? snapshot.data : null, error, pending };
}
