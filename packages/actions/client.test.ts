import { describe, expect, test } from "bun:test";
import { type Request, RequestFrame, type Response, ResponseFrame, type Transport } from "@ownmcp/protocol/interface";
import { type Cause, Effect, Queue, Result, type Scope, Stream } from "effect";
import { makeClient } from "./client.ts";
import { type ActionNameForm, registry } from "./registry.ts";

type Holds<T extends true> = T;
type Refused<Name extends string> = [ActionNameForm<Name>] extends [never] ? true : false;

export type NamesOutsideNounAndVerbAreRefused = Holds<
  [Refused<"status">, Refused<"status show extra">, Refused<" show">, Refused<"status ">, Refused<"status  show">] extends [true, true, true, true, true] ? true : false
>;
export type NamesOfNounAndVerbAreAccepted = Holds<[Refused<"schema">, Refused<"settings set">, Refused<"app delete-data">] extends [false, false, false] ? true : false>;

const engineAnswering = (answer: (request: Request) => Response) =>
  Effect.gen(function* () {
    const replies = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const sent: Request[] = [];
    const transport: Transport = {
      send: (frame) => {
        const request = Result.getOrThrow(RequestFrame.decode(frame));
        sent.push(request);
        return Queue.offer(replies, ResponseFrame.encode(answer(request))).pipe(Effect.asVoid);
      },
      receive: Stream.fromQueue(replies),
    };
    return { client: yield* makeClient(transport), sent };
  });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

describe("the interface client", () => {
  test("has one method per action of the registry", async () => {
    const methods = await run(engineAnswering(({ id }) => ({ id, ok: true, output: {} })).pipe(Effect.map(({ client }) => Object.keys(client))));
    expect(methods.sort()).toEqual(Object.keys(registry).sort());
  });

  test("sends the action with its input and returns the decoded output", async () => {
    const { output, sent } = await run(
      Effect.gen(function* () {
        const engine = yield* engineAnswering(({ id }) => ({ id, ok: true, output: { autostart: true } }));
        return { output: yield* engine.client["settings set"]({ autostart: true }), sent: engine.sent };
      }),
    );
    expect(output).toEqual({ autostart: true });
    expect(sent.map(({ action, input }) => ({ action, input }))).toEqual([{ action: "settings set", input: { autostart: true } }]);
  });

  test("refuses an input outside its schema as InputInvalid and sends nothing", async () => {
    const input = { autostart: true, theme: "dark" };
    const { error, sent } = await run(
      Effect.gen(function* () {
        const engine = yield* engineAnswering(({ id }) => ({ id, ok: true, output: { autostart: true } }));
        return { error: yield* Effect.flip(engine.client["settings set"](input)), sent: engine.sent };
      }),
    );
    expect(error._tag).toBe("InputInvalid");
    expect(sent).toEqual([]);
  });

  test("returns an error of the catalog as a typed failure", async () => {
    const error = await run(
      engineAnswering(({ id }) => ({ id, ok: false, error: { _tag: "AccountPaused" } })).pipe(Effect.flatMap(({ client }) => Effect.flip(client["status show"]({})))),
    );
    expect(error).toEqual({ _tag: "AccountPaused" });
  });

  test("reports an output outside its schema as an unknown outcome", async () => {
    const error = await run(
      engineAnswering(({ id }) => ({ id, ok: true, output: { autostart: "yes" } })).pipe(Effect.flatMap(({ client }) => Effect.flip(client["settings show"]({})))),
    );
    expect(error).toEqual({ _tag: "OutcomeUnknown" });
  });
});
