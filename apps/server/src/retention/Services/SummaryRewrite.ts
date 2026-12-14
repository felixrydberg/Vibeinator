import type { ModelSelection, ProviderStartOptions } from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect } from "effect";
import type { TextGenerationError } from "../../git/Errors.ts";
import type { SummaryRewriteInput, SummaryRewriteOutput } from "../summaryRewrite.ts";

export interface SummaryRewriteRequest extends SummaryRewriteInput {
  readonly cwd: string;
  readonly model?: string;
  readonly modelSelection?: ModelSelection;
  readonly providerOptions?: ProviderStartOptions;
}

export interface SummaryRewriteShape {
  readonly rewrite: (
    input: SummaryRewriteRequest,
  ) => Effect.Effect<SummaryRewriteOutput, TextGenerationError>;
}

export class SummaryRewrite extends ServiceMap.Service<SummaryRewrite, SummaryRewriteShape>()(
  "vibeinator/retention/SummaryRewrite",
) {}
