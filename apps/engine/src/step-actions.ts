import { steps } from "@ownmcp.dev/actions/steps";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { said } from "@ownmcp.dev/core/log";
import { Context, Effect } from "effect";
import { PersonSteps } from "./connect.ts";

export const FromTheApp = Context.Reference<Effect.Effect<boolean>>("ownmcp/engine/FromTheApp", { defaultValue: () => Effect.succeed(false) });

const denied: CatalogError = { _tag: "GrantDenied" };

export const layerSteps = steps.toLayer({
  "step value": ({ attempt, step, values, way }) => Effect.flatMap(PersonSteps, ({ answer, choose }) => (way === undefined ? answer(attempt, step, values) : choose(attempt, step, way))),
  "step show": ({ attempt, step }) =>
    Effect.gen(function* () {
      if (yield* yield* FromTheApp) return yield* (yield* PersonSteps).show(attempt, step);
      yield* Effect.logWarning(said`OwnMCP kept the code of a sign-in back, because the caller is not the OwnMCP app.`);
      return yield* Effect.fail(denied);
    }),
});
