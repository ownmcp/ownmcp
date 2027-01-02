import type { Call } from "@ownmcp.dev/actions/cli";
import { type Declared, actions } from "@ownmcp.dev/actions/registry";
import { steps } from "@ownmcp.dev/actions/steps";
import { AccountConnectRequest, AccountConnectState, type StepField } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Console, Effect, Schema } from "effect";
import type { RpcGroup } from "effect/rpc";
import { isTyped, pipedLine, pipedWhole, typedValues } from "./typed-value.ts";

const isRequest = Schema.is(AccountConnectRequest);

const isState = Schema.is(AccountConnectState);

const unreadable: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "Standard input holds no value: it takes UTF-8 text of at most 64 KiB." }], paths: [] };

const withoutStep: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "--way picks a way of one step, so give --form follow with the attempt and the step." }], paths: ["/way"] };

const valuesFor = (fields: ReadonlyArray<StepField>, secretStdin: boolean) =>
  Effect.gen(function* () {
    const secret = fields.some((field) => field.secret);
    if (secretStdin && !secret) return undefined;
    if (yield* isTyped) return yield* typedValues(fields);
    if (fields.length > 1 || secret !== secretStdin) return undefined;
    const piped = yield* secret ? pipedWhole : pipedLine;
    if (piped._tag === "Unreadable") return yield* Effect.fail(unreadable);
    return piped._tag === "None" ? undefined : [piped.value];
  });

type Engine<E, R> = <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) => (name: string, input: unknown) => Effect.Effect<unknown, CatalogError | E, R>;

export const withStepValues = <E, R>(engine: Engine<E, R>): Call<E, R> => {
  const call = engine(actions);
  return (name, input, _, { secretStdin, way }) =>
    Effect.gen(function* () {
      if (way !== undefined) {
        if (!isRequest(input) || input.form !== "follow" || input.step === undefined) return yield* Effect.fail(withoutStep);
        return yield* engine(steps)("step value", { attempt: input.attempt, step: input.step, way });
      }
      const reply = yield* call(name, input);
      if (name !== "account connect" || !isRequest(input) || input.form !== "follow" || input.state !== undefined) return reply;
      if (!isState(reply) || reply.state !== "step" || reply.step.id !== input.step || !("fields" in reply.step)) return reply;
      const { attempt, step } = reply;
      const values = yield* valuesFor(step.fields, secretStdin);
      if (values !== undefined) return yield* engine(steps)("step value", { attempt, step: step.id, values: Object.fromEntries(step.fields.flatMap(({ name: field }, index) => (values[index] === undefined ? [] : [[field, values[index]]]))) });
      yield* Console.error("This step waits for a value. Enter it in the OwnMCP app.");
      return reply;
    });
};
