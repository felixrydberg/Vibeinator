import { ServiceMap } from "effect";
import type { Effect, Scope } from "effect";
import type { PersistenceSqlError } from "../../persistence/Errors.ts";
import type { SummaryStoreRepositoryError } from "../../persistence/Services/SummaryStore.ts";
import type { InformationScope } from "@synara/contracts";

export interface SummaryRewriteMaintenanceShape {
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void, unknown>;
  /** Refreshes durable summaries before a boundary snapshot is assembled. */
  readonly refresh: (
    scope: InformationScope,
  ) => Effect.Effect<"refreshed" | "unchanged" | "fallback", never>;
}

export class SummaryRewriteMaintenance extends ServiceMap.Service<
  SummaryRewriteMaintenance,
  SummaryRewriteMaintenanceShape
>()("vibeinator/retention/SummaryRewriteMaintenance") {}
