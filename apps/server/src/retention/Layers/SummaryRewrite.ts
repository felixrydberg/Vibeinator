import { Effect, Layer } from "effect";
import { TextGenerationError } from "../../git/Errors.ts";
import { TextGeneration } from "../../git/Services/TextGeneration.ts";
import { validateSummaryRewrite } from "../summaryRewrite.ts";
import { SummaryRewrite, type SummaryRewriteShape } from "../Services/SummaryRewrite.ts";

const make = Effect.gen(function* () {
  const generation = yield* TextGeneration;
  const rewrite: SummaryRewriteShape["rewrite"] = (input) =>
    (generation.rewriteSummary
      ? generation.rewriteSummary({
          cwd: input.cwd,
          ...(input.current?.text ? { previousSummary: input.current.text } : {}),
          sections: input.candidates.map((candidate) => ({
            candidateId: candidate.candidateId,
            text: candidate.sourceText ?? JSON.stringify(candidate),
            sourceWatermark: candidate.sourceWatermark,
          })),
          ...(input.model ? { model: input.model } : {}),
          ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
          ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
        })
      : Effect.fail(
          new TextGenerationError({
            operation: "rewriteSummary",
            detail: "Selected provider does not support summary rewrite.",
          }),
        )
    ).pipe(
      Effect.flatMap((result) => {
        const output = validateSummaryRewrite(input, result);
        return output
          ? Effect.succeed(output)
          : Effect.fail(
              new TextGenerationError({
                operation: "rewriteSummary",
                detail: "Provider returned invalid summary output.",
              }),
            );
      }),
    );
  return { rewrite } satisfies SummaryRewriteShape;
});

export const SummaryRewriteLive = Layer.effect(SummaryRewrite, make);
