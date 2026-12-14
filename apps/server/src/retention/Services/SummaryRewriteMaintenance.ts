import { ServiceMap } from "effect";
import type { Effect, Scope } from "effect";
import type { PersistenceSqlError } from "../../persistence/Errors.ts";
import type { SummaryStoreRepositoryError } from "../../persistence/Services/SummaryStore.ts";

export interface SummaryRewriteMaintenanceShape {
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void, unknown>;
}

export class SummaryRewriteMaintenance extends ServiceMap.Service<
  SummaryRewriteMaintenance,
  SummaryRewriteMaintenanceShape
>()("vibeinator/retention/SummaryRewriteMaintenance") {}
