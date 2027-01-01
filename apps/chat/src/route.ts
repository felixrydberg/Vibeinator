import type {
  CommanderProvider,
  CommanderProviderStatus,
  CommanderTurn,
} from "../../../packages/contracts/src/commander.ts";
import type { ProviderReasoningEffort } from "../../../packages/contracts/src/providerCli.ts";
import {
  providerEffortLabel,
  providerModelLabel,
} from "../../../packages/shared/src/providerModelDisplay.ts";
import { providerNames } from "./types.ts";

/** What the next message is sent with. Empty means "Auto". */
export type ModelChoice = {
  provider: CommanderProvider;
  model: string;
  reasoningEffort: ProviderReasoningEffort | "";
};
/** The parts of a turn that say what was asked for and what the provider used. */
export type TurnRoute = Pick<CommanderTurn, "provider" | "model" | "reasoningEffort" | "used">;

/** The last route sent to a provider, without parts the provider no longer offers. */
export function rememberedRoute(status: CommanderProviderStatus | undefined) {
  const last = status?.lastRoute;
  const known =
    !!last?.model &&
    (status!.models.includes(last.model) ||
      status!.capabilities.modelAliases?.some(
        (option) =>
          option.id === last.model ||
          Object.values(option.effortModels ?? {}).includes(last.model!),
      ));
  const model = known ? last.model! : "";
  // The effort belongs to the remembered model, so it only applies while that model is selected.
  const effortFor = (selected: string): ProviderReasoningEffort | "" =>
    last?.reasoningEffort &&
    (last.model ?? "") === selected &&
    status!.capabilities.reasoningEfforts?.includes(last.reasoningEffort)
      ? last.reasoningEffort
      : "";
  return { model, effortFor };
}

/** The choice for a new thread that nothing has been picked for. */
export function providerChoice(
  provider: CommanderProvider,
  status: CommanderProviderStatus | undefined,
): ModelChoice {
  const { model, effortFor } = rememberedRoute(status);
  return { provider, model, reasoningEffort: effortFor(model) };
}

/**
 * A thread shows its running turn, else what was picked and not yet sent, else its latest turn.
 * A thread without any of these takes the choice for new threads.
 */
export function threadRoute(
  running: TurnRoute | undefined,
  picked: ModelChoice | undefined,
  latest: TurnRoute | undefined,
  fallback: ModelChoice,
): ModelChoice {
  const turn = running ?? (picked ? undefined : latest);
  if (!turn || turn.provider === "unknown") return picked ?? fallback;
  return {
    provider: turn.provider,
    model: turn.model ?? "",
    reasoningEffort: turn.reasoningEffort ?? "",
  };
}

/** What "Auto" turned into the last time this thread left the same part to the provider. */
export function autoUsed(turns: readonly TurnRoute[], route: ModelChoice) {
  const same = turns.filter((turn) => turn.provider === route.provider);
  // The default effort depends on the model, so it has to be the same model that was asked for.
  const effortFrom = same.findLast(
    (turn) => !turn.reasoningEffort && (turn.model ?? "") === route.model,
  );
  return {
    model: route.model
      ? undefined
      : (same.findLast((turn) => !turn.model)?.used?.model ?? undefined),
    effort: route.reasoningEffort ? undefined : (effortFrom?.used?.reasoningEffort ?? undefined),
  };
}

/** A model's name as it reads after the provider's name. */
export function modelName(provider: CommanderProvider, model: string, effort?: string) {
  const label = providerModelLabel(model, effort);
  const prefix = providerNames[provider] + " ";
  return label.startsWith(prefix) ? label.slice(prefix.length) : label;
}

/** A reply's label: what the provider used, else what was asked for. */
export function replyLabel(turn: TurnRoute | undefined | null) {
  if (!turn || turn.provider === "unknown") return "Agent";
  const effort = turn.used?.reasoningEffort ?? turn.reasoningEffort;
  const model = turn.used?.model ?? turn.model;
  return [
    providerNames[turn.provider],
    model ? modelName(turn.provider, model, effort) : null,
    effort ? `${providerEffortLabel(effort)} effort` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
