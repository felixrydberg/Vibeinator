import { useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { IconCheck, IconChevronDown } from "@tabler/icons-react";
import type {
  CommanderProvider,
  CommanderProviderStatus,
} from "../../../packages/contracts/src/commander.ts";
import type {
  ProviderModelAlias,
  ProviderReasoningEffort,
} from "../../../packages/contracts/src/providerCli.ts";
import {
  providerEffortLabel,
  providerModelLabel,
} from "../../../packages/shared/src/providerModelDisplay.ts";
import { providerIds, providerNames, type Workspace } from "./types.ts";

export type ModelChoice = {
  provider: CommanderProvider;
  model: string;
  reasoningEffort: ProviderReasoningEffort | "";
};

export function resolveModelChoice(app: Workspace, value: ModelChoice) {
  const selectedModelOption = app.providers
    .get(value.provider)
    ?.capabilities.modelAliases?.find(
      (option) =>
        option.id === value.model || Object.values(option.effortModels ?? {}).includes(value.model),
    );
  const selectedModelEffort = selectedModelOption?.effortModels
    ? (Object.entries(selectedModelOption.effortModels).find(
        ([, model]) => model === value.model,
      )?.[0] as ProviderReasoningEffort | undefined)
    : undefined;
  const activeEffort: ProviderReasoningEffort | "" =
    value.reasoningEffort || selectedModelEffort || "";
  return {
    selectedModelOption,
    selectedModelEffort,
    activeEffort,
  };
}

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

function modelChoiceKey(provider: CommanderProvider, model: string) {
  return JSON.stringify([provider, model]);
}

export function ModelSelector({
  app,
  value,
  onModelChange,
  onEffortChange = onModelChange,
  disabled,
}: {
  app: Workspace;
  value: ModelChoice;
  onModelChange: (choice: ModelChoice) => void;
  onEffortChange?: (choice: ModelChoice) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const provider = app.providers.get(value.provider);
  const modelGroups = providerIds.map((id) => {
    const status = app.providers.get(id);
    const options: ProviderModelAlias[] = status
      ? [
          ...(status.capabilities.modelAliases ??
            status.models.map((model) => ({ id: model, label: model }))),
        ]
      : [];
    if (
      id === value.provider &&
      value.model &&
      !options.some(
        (option) =>
          option.id === value.model ||
          Object.values(option.effortModels ?? {}).includes(value.model),
      )
    )
      options.push({ id: value.model, label: value.model });
    return {
      provider: id,
      options,
    };
  });
  const selectedModelOption = modelGroups
    .find(({ provider: providerId }) => providerId === value.provider)
    ?.options.find(
      (option) =>
        option.id === value.model || Object.values(option.effortModels ?? {}).includes(value.model),
    );
  const { activeEffort } = resolveModelChoice(app, value);
  const modelChoiceByValue = new Map<string, ModelChoice>(
    modelGroups.flatMap(({ provider: providerId, options }) =>
      options.map((option) => {
        const modelEffort = option.effortModels;
        const effort: ProviderReasoningEffort | "" = modelEffort
          ? providerId === value.provider && activeEffort && modelEffort[activeEffort]
            ? activeEffort
            : (option.defaultEffort ?? "")
          : providerId === value.provider
            ? activeEffort
            : "";
        const choice = {
          provider: providerId,
          model: effort && modelEffort ? (modelEffort[effort] ?? option.id) : option.id,
          reasoningEffort: effort,
        };
        return [modelChoiceKey(providerId, option.id), choice] as const;
      }),
    ),
  );
  const selectedModelLabel =
    selectedModelOption?.label ??
    (value.model ? providerModelLabel(value.model, activeEffort) : "Auto");
  const modelEfforts = selectedModelOption?.effortModels;
  const hasAutoEffort =
    modelEfforts === undefined ||
    selectedModelOption?.defaultEffort === undefined ||
    selectedModelOption.id === value.model;
  const effortOptions =
    modelEfforts !== undefined
      ? (Object.keys(modelEfforts) as ProviderReasoningEffort[])
      : value.provider === "antigravity"
        ? []
        : (provider?.capabilities.reasoningEfforts ?? []);
  const effortLabel = activeEffort ? providerEffortLabel(activeEffort) : "Auto";

  return (
    <Menu.Root open={open} onOpenChange={setOpen} modal={false}>
      <Menu.Trigger
        id="model-menu-trigger"
        aria-label="Model, provider, and effort settings"
        disabled={disabled}
        className="flex h-7 max-w-60 min-w-0 items-center gap-1 rounded-md px-2 text-ui-sm text-muted-foreground hover:bg-muted disabled:opacity-50"
      >
        <span className="shrink-0">{providerNames[value.provider]}</span>
        <span aria-hidden="true">·</span>
        <span className="min-w-0 truncate">{selectedModelLabel}</span>
        {effortOptions.length > 0 && <span className="shrink-0">· {effortLabel}</span>}
        <IconChevronDown size={13} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="top" align="start" sideOffset={8} className="z-50">
          <Menu.Popup className="flex max-h-[min(28rem,70vh)] min-w-72 flex-col overflow-hidden rounded-lg border bg-card text-ui-sm shadow-lg">
            <div className="min-h-0 flex-1 overflow-y-auto p-1">
              <Menu.RadioGroup
                value={
                  selectedModelOption ? modelChoiceKey(value.provider, selectedModelOption.id) : ""
                }
                onValueChange={(selected) => {
                  const choice = modelChoiceByValue.get(selected);
                  if (choice) {
                    setOpen(false);
                    onModelChange(choice);
                  }
                }}
              >
                {modelGroups.map((group, index) => (
                  <Menu.Group key={group.provider}>
                    {index > 0 && <Menu.Separator className="my-1 border-t" />}
                    <Menu.GroupLabel className="px-2 py-1 text-ui-xs font-medium text-muted-foreground">
                      {providerNames[group.provider]}
                    </Menu.GroupLabel>
                    {group.options.map((option) => (
                      <Menu.RadioItem
                        key={modelChoiceKey(group.provider, option.id)}
                        value={modelChoiceKey(group.provider, option.id)}
                        className="flex items-center gap-2 rounded-sm px-2 py-1.5 outline-none data-highlighted:bg-muted"
                      >
                        <span className="flex-1">{option.label}</span>
                        <Menu.RadioItemIndicator>
                          <IconCheck size={14} />
                        </Menu.RadioItemIndicator>
                      </Menu.RadioItem>
                    ))}
                  </Menu.Group>
                ))}
              </Menu.RadioGroup>
            </div>
            <section aria-label="Reasoning effort" className="shrink-0 border-t p-2">
              <Menu.Group>
                <Menu.GroupLabel className="px-2 py-1 text-ui-xs font-medium text-muted-foreground">
                  Effort
                </Menu.GroupLabel>
                {effortOptions.length > 0 ? (
                  <Menu.RadioGroup
                    value={activeEffort}
                    onValueChange={(selected) => {
                      const reasoningEffort = selected as ProviderReasoningEffort | "";
                      const model = reasoningEffort
                        ? modelEfforts?.[reasoningEffort]
                        : modelEfforts !== undefined
                          ? selectedModelOption?.id
                          : undefined;
                      setOpen(false);
                      onEffortChange({
                        ...value,
                        model: model ?? value.model,
                        reasoningEffort,
                      });
                    }}
                  >
                    <div className="flex flex-wrap gap-1">
                      {hasAutoEffort && (
                        <Menu.RadioItem
                          value=""
                          className="flex items-center gap-1 rounded-md px-2 py-1 capitalize outline-none hover:bg-muted data-checked:bg-muted data-highlighted:bg-muted"
                        >
                          <span>Auto</span>
                          <Menu.RadioItemIndicator>
                            <IconCheck size={12} />
                          </Menu.RadioItemIndicator>
                        </Menu.RadioItem>
                      )}
                      {effortOptions.map((effort) => (
                        <Menu.RadioItem
                          key={effort}
                          value={effort}
                          className="flex items-center gap-1 rounded-md px-2 py-1 capitalize outline-none hover:bg-muted data-checked:bg-muted data-highlighted:bg-muted"
                        >
                          <span>{providerEffortLabel(effort)}</span>
                          <Menu.RadioItemIndicator>
                            <IconCheck size={12} />
                          </Menu.RadioItemIndicator>
                        </Menu.RadioItem>
                      ))}
                    </div>
                  </Menu.RadioGroup>
                ) : (
                  <p className="px-2 py-1 text-ui-xs text-muted-foreground">
                    Choose a model to see its supported effort levels.
                  </p>
                )}
              </Menu.Group>
            </section>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
