import type { CatalogError } from "@ownmcp/contracts/errors";
import { makeRequester, type Transport } from "@ownmcp/protocol/interface";
import { Effect, Result, Schema } from "effect";
import { type ActionName, type Declaration, type Input, type Output, registry } from "./registry.ts";

export type Client = { readonly [A in ActionName]: (input: Input<A>) => Effect.Effect<Output<A>, CatalogError> };

const strict = { onExcessProperty: "error" } as const;

export const makeClient = Effect.fnUntraced(function* (transport: Transport) {
  const request = yield* makeRequester(transport);
  const method = (name: ActionName, declaration: Declaration) => {
    const encodeInput = Schema.encodeUnknownResult(Schema.toCodecJson(declaration.input), strict);
    const decodeOutput = Schema.decodeUnknownResult(Schema.toCodecJson(declaration.output), strict);
    return (input: unknown): Effect.Effect<unknown, CatalogError> =>
      Result.match(encodeInput(input), {
        onFailure: (issue) => Effect.fail<CatalogError>({ _tag: "InputInvalid", message: issue.message }),
        onSuccess: (json) =>
          request(name, json).pipe(
            Effect.flatMap((output) =>
              Result.match(decodeOutput(output), { onFailure: () => Effect.fail<CatalogError>({ _tag: "OutcomeUnknown" }), onSuccess: Effect.succeed }),
            ),
          ),
      });
  };
  const names = Object.keys(registry) as readonly ActionName[];
  return Object.fromEntries(names.map((name) => [name, method(name, registry[name])])) as Client;
});
