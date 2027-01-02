import { describe, expect, test } from "bun:test";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Cause, Effect, Exit, Fiber, Latch, Logger, Option, Queue, Result, Schema, type Scope, Semaphore, Stream } from "effect";
import { RpcGroup } from "effect/rpc";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { type Client, connect, connectCaller, type Methods } from "./client.ts";
import { type ActionNameForm, type ActionOptions, action, actions, collisionsOf, group } from "./registry.ts";

type Holds<T extends true> = T;
type Refused<Name extends string> = [ActionNameForm<Name>] extends [never] ? true : false;

export type NamesOutsideNounAndVerbAreRefused = Holds<
  [Refused<"status">, Refused<"status show extra">, Refused<" show">, Refused<"status ">, Refused<"status  show">] extends [true, true, true, true, true] ? true : false
>;
export type NamesOfNounAndVerbAreAccepted = Holds<[Refused<"schema">, Refused<"settings set">, Refused<"app delete-data">] extends [false, false, false] ? true : false>;
export type NamesOfThreeWordsOutsideAppRecordsAreRefused = Holds<
  [Refused<"user records export">, Refused<"app records export all">, Refused<"app records ">, Refused<"app records  export">] extends [true, true, true, true] ? true : false
>;
export type NamesUnderAppRecordsAreAccepted = Holds<[Refused<"app records export">, Refused<"app records restore">] extends [false, false] ? true : false>;

type Fields = { readonly payload: typeof Schema.Void; readonly success: typeof Schema.Void; readonly error: typeof CatalogError };
export type ADeclarationWithoutAnEffectClassIsRefused = Holds<[Fields & { readonly description: string; readonly mcp: "none" }] extends [ActionOptions<typeof Schema.Void, typeof Schema.Void, typeof CatalogError>] ? false : true>;
export type ADeclarationWithoutADescriptionIsRefused = Holds<[Fields & { readonly effect: "read"; readonly mcp: "none" }] extends [ActionOptions<typeof Schema.Void, typeof Schema.Void, typeof CatalogError>] ? false : true>;
export type ADeclarationWithoutAnMcpExposureIsRefused = Holds<[Fields & { readonly description: string; readonly effect: "read" }] extends [ActionOptions<typeof Schema.Void, typeof Schema.Void, typeof CatalogError>] ? false : true>;

type SettingsSet = RpcGroup.HandlerFrom<RpcGroup.Rpcs<typeof actions>, "settings set">;
export type AHandlerWithAWrongReturnTypeIsRefused = Holds<[() => Effect.Effect<{ readonly autostart: "yes"; readonly updates: boolean }>] extends [SettingsSet] ? false : true>;
export type AHandlerWithTheDeclaredReturnTypeIsAccepted = Holds<[() => Effect.Effect<{ readonly autostart: boolean; readonly updates: boolean }>] extends [SettingsSet] ? true : false>;

type Sent = { readonly id: string | number; readonly action: string; readonly input: unknown };

const RequestLine = Schema.fromJsonString(Schema.Struct({ _tag: Schema.String, id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])), tag: Schema.optionalKey(Schema.String), payload: Schema.optionalKey(Schema.Unknown), requestId: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])) }));

const encoder = new TextEncoder();

const success = (value: unknown) => ({ _tag: "Success", value });
const failure = (error: unknown) => ({ _tag: "Failure", cause: [{ _tag: "Fail", error }] });

const standInOf = <C>(open: (socket: Socket.Socket) => Effect.Effect<C, never, Scope.Scope>) =>
  Effect.gen(function* () {
    const up = new TransformStream<Uint8Array, Uint8Array>();
    const down = new TransformStream<Uint8Array, Uint8Array>();
    const writer = down.writable.getWriter();
    const sent: Sent[] = [];
    const running = Latch.makeUnsafe(true);
    const pong = Effect.promise(() => writer.write(encoder.encode('{"_tag":"Pong"}\n')));
    const arrivals = yield* Queue.unbounded<Sent>();
    const ends = yield* Queue.unbounded<string | number>();
    yield* Stream.fromReadableStream({ evaluate: () => up.readable, onError: (error) => error }).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.flatMap(Schema.decodeUnknownEffect(RequestLine)(line), (message) => {
          if (message._tag === "Ping") return Effect.asVoid(Effect.forkScoped(running.whenOpen(pong)));
          if (message._tag === "Interrupt" && message.requestId !== undefined) return Queue.offer(ends, message.requestId);
          if (message._tag !== "Request" || message.id === undefined || message.tag === undefined) return Effect.void;
          const request = { id: message.id, action: message.tag, input: message.payload };
          sent.push(request);
          return Queue.offer(arrivals, request);
        }),
      ),
      Effect.forkScoped,
    );
    const line = (text: string) => Effect.promise(() => writer.write(encoder.encode(text)));
    const socket = yield* Socket.fromTransformStream(Effect.succeed({ readable: down.readable, writable: up.writable }));
    return {
      client: yield* open(socket),
      sent,
      arrived: Queue.take(arrivals),
      ended: Queue.take(ends),
      answer: (request: Sent, exit: object) => line(`${JSON.stringify({ _tag: "Exit", requestId: request.id, exit })}\n`),
      line,
      cut: Effect.promise(() => writer.close()),
      stall: running.close,
      goOn: running.open,
    };
  });

const standInWith = (methods: Methods) => standInOf((socket) => connect(socket, { methods }));

const standIn = standInWith(new Map());

const answering = (exit: (request: Sent) => object) =>
  Effect.gen(function* () {
    const engine = yield* standIn;
    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(engine.arrived, (request) => engine.answer(request, exit(request)))));
    return engine;
  });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

describe("the interface client", () => {
  test("has one method per action of the registry", async () => {
    const methods = await run(answering(() => success({})).pipe(Effect.map(({ client }) => Object.keys(client))));
    expect(methods.sort()).toEqual([...actions.requests.keys()].sort());
  });

  test("sends the action with its input and returns the decoded output", async () => {
    const { output, sent } = await run(
      Effect.gen(function* () {
        const engine = yield* answering(() => success({ autostart: true, updates: true }));
        return { output: yield* engine.client["settings set"]({ autostart: true }), sent: engine.sent };
      }),
    );
    expect(output).toEqual({ autostart: true, updates: true });
    expect(sent.map(({ action, input }) => ({ action, input }))).toEqual([{ action: "settings set", input: { autostart: true } }]);
  });

  test("refuses an input outside its schema as InputInvalid and sends nothing", async () => {
    const input = { autostart: true, theme: "dark" };
    const { error, sent } = await run(
      Effect.gen(function* () {
        const engine = yield* answering(() => success({ autostart: true, updates: true }));
        return { error: yield* Effect.flip(engine.client["settings set"](input)), sent: engine.sent };
      }),
    );
    expect(error._tag).toBe("InputInvalid");
    expect(sent).toEqual([]);
  });

  test("returns an error of the catalog as a typed failure", async () => {
    const error = await run(answering(() => failure({ _tag: "AccountPaused" })).pipe(Effect.flatMap(({ client }) => Effect.flip(client["status show"]({})))));
    expect(error).toEqual({ _tag: "AccountPaused" });
  });

});

const failures = {
  "a cut connection": (engine: Effect.Success<typeof standIn>) => engine.cut,
  "a line that is no JSON": (engine: Effect.Success<typeof standIn>) => engine.line("garbage\n"),
} as const;

describe("a client with two calls in flight", () => {
  test.each(Object.keys(failures) as (keyof typeof failures)[])("says after %s that the outcome of the write is unknown and that the read can be tried again, sends no request again, and a new connection serves a fresh request", async (name) => {
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* standIn;
        const write = yield* Effect.forkChild(Effect.flip(engine.client["settings set"]({ autostart: true })));
        yield* engine.arrived;
        const read = yield* Effect.forkChild(Effect.flip(engine.client["settings show"]({})));
        yield* engine.arrived;
        yield* failures[name](engine);
        const ended = [yield* Fiber.join(write), yield* Fiber.join(read)];
        const fresh = yield* answering(() => success({ autostart: false, updates: true }));
        return { ended, sent: engine.sent.map(({ action }) => action), fresh: yield* fresh.client["settings show"]({}) };
      }),
    );
    expect(seen).toEqual({ ended: [{ _tag: "OutcomeUnknown" }, { _tag: "EngineStopped" }], sent: ["settings set", "settings show"], fresh: { autostart: false, updates: true } });
  });

  test("answers a later call on the lost connection with OutcomeUnknown and sends it nowhere", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* standIn;
        const write = yield* Effect.forkChild(Effect.flip(engine.client["settings set"]({ autostart: true })));
        yield* engine.arrived;
        yield* engine.cut;
        yield* Fiber.join(write);
        const later = yield* Effect.flip(engine.client["settings set"]({ autostart: true }));
        return { later, sent: engine.sent.length };
      }),
    );
    expect(seen).toEqual({ later: { _tag: "OutcomeUnknown" }, sent: 1 });
  });
});

describe("a call right after the client connected", () => {
  const connected = (ends: "before the call" | "after its first line") =>
    Effect.suspend(() => {
      let end = () => {};
      const readable = new ReadableStream<Uint8Array>({ start: (controller) => void (end = () => controller.close()) });
      const writable = new WritableStream<Uint8Array>({ write: () => (ends === "after its first line" ? end() : undefined) });
      if (ends === "before the call") end();
      return Effect.flatMap(Socket.fromTransformStream(Effect.succeed({ readable, writable })), (socket) => connect(socket));
    });
  const calls: ReadonlyArray<readonly [action: string, ended: CatalogError["_tag"], call: (client: Client) => Effect.Effect<unknown, CatalogError>]> = [
    ["settings show", "EngineStopped", (client) => client["settings show"]({})],
    ["settings set", "OutcomeUnknown", (client) => client["settings set"]({ autostart: true })],
  ];
  const lost = calls.flatMap(([action, ended, call]) => (["before the call", "after its first line"] as const).map((ends) => [action, ended, ends, call] as const));

  test.each(lost)("of %s ends as %s when the connection ends %s, whatever the caller did before", async (_, ended, ends, call) => {
    const afterSteps = (steps: number) =>
      Effect.gen(function* () {
        for (let step = 0; step < steps; step++) yield* Effect.sync(() => step);
        return yield* Effect.flip(call(yield* connected(ends)));
      }).pipe(Effect.scoped, Effect.timeoutOption("3 seconds"), Effect.map(Option.match({ onNone: () => `waits after ${steps} steps`, onSome: ({ _tag }) => _tag })));
    const errors = await run(Effect.forEach(Array.from({ length: 512 }, (_, index) => index * 4), afterSteps, { concurrency: 32 }));
    expect(errors.filter((error) => error !== ended)).toEqual([]);
  });

  test("is not sent once its caller has left, and the connection serves the next call", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* standIn;
        const left = yield* Effect.forkChild(engine.client["settings set"]({ autostart: false }), { startImmediately: true });
        yield* Fiber.interrupt(left);
        const next = yield* Effect.forkChild(engine.client["settings show"]({}));
        yield* engine.answer(yield* engine.arrived, success({ autostart: true, updates: true }));
        return { next: yield* Fiber.join(next), sent: engine.sent.map(({ action }) => action) };
      }),
    );
    expect(seen).toEqual({ next: { autostart: true, updates: true }, sent: ["settings show"] });
  });
});

describe("a client whose engine stands still", () => {
  const twoCalls = Effect.gen(function* () {
    const engine = yield* standIn;
    const write = yield* Effect.forkChild(Effect.result(engine.client["settings set"]({ autostart: true })));
    const first = yield* engine.arrived;
    const read = yield* Effect.forkChild(Effect.result(engine.client["settings show"]({})));
    const second = yield* engine.arrived;
    yield* engine.stall;
    return { engine, write, read, requests: [first, second] };
  });

  const pass = (seconds: number) => Effect.repeat(TestClock.adjust("1 second"), { times: seconds - 1 });

  const onTestClock = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => run(Effect.provide(effect, TestClock.layer()));

  test("for 12 s gets the answers of both open calls after that, and sends no request again", async () => {
    const seen = await onTestClock(
      Effect.gen(function* () {
        const { engine, write, read, requests } = yield* twoCalls;
        yield* pass(12);
        yield* engine.goOn;
        yield* Effect.forEach(requests, (request) => engine.answer(request, success({ autostart: true, updates: true })));
        return { ended: [yield* Fiber.join(write), yield* Fiber.join(read)], sent: engine.sent.map(({ action }) => action) };
      }),
    );
    expect(seen).toEqual({ ended: [Result.succeed({ autostart: true, updates: true }), Result.succeed({ autostart: true, updates: true })], sent: ["settings set", "settings show"] });
  });

  test("and stays silent keeps both open calls for 30 s and ends them within 5 s after that", async () => {
    const seen = await onTestClock(
      Effect.gen(function* () {
        const { engine, write, read } = yield* twoCalls;
        yield* pass(30);
        const open = [write.pollUnsafe(), read.pollUnsafe()];
        yield* pass(5);
        return { open, ended: [yield* Fiber.join(write), yield* Fiber.join(read)], sent: engine.sent.length };
      }),
    );
    expect(seen).toEqual({ open: [undefined, undefined], ended: [Result.fail({ _tag: "OutcomeUnknown" }), Result.fail({ _tag: "EngineStopped" })], sent: 2 });
  });
});

describe("the declarations", () => {
  const declared = (name: "schema" | "settings set" | "settings show") =>
    action(name, { description: "A declaration of the test.", effect: "read", mcp: "none", payload: Schema.Struct({}), success: Schema.Struct({}), error: CatalogError });

  test("pass the declarations of the registry", () => {
    expect(collisionsOf([...actions.requests.values()])).toEqual([]);
  });

  test.each([
    ["two actions with one name", "two actions are named settings set", [declared("settings set"), declared("settings set")]],
    ["an action whose command is a prefix of another", "the command schema is a prefix of schema show", [declared("schema"), action("schema show", { description: "A test.", effect: "read", mcp: "none", payload: Schema.Struct({}), success: Schema.Struct({}), error: CatalogError })]],
    ["two actions whose MCP names are equal", "two actions share the MCP name ownmcp_app_delete_data", [action("app delete-data", { description: "A test.", effect: "write", mcp: "none", payload: Schema.Struct({}), success: Schema.Struct({}), error: CatalogError }), action("app-delete data", { description: "A test.", effect: "write", mcp: "none", payload: Schema.Struct({}), success: Schema.Struct({}), error: CatalogError })]],
  ])("refuse %s", (_, reason, rpcs) => {
    expect(collisionsOf(rpcs).map((collision) => collision.reason)).toContain(reason);
  });
});

describe("the record of a call's method", () => {
  test("is gone after 40 calls on a lost connection", async () => {
    const methods: Methods = new Map();
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* standInWith(methods);
        const write = yield* Effect.forkChild(Effect.flip(engine.client["settings set"]({ autostart: true })));
        yield* engine.arrived;
        yield* engine.cut;
        yield* Fiber.join(write);
        const later = yield* Effect.forEach(Array.from({ length: 40 }), () => Effect.flip(engine.client["settings show"]({})));
        return { later: new Set(later.map((error) => error._tag)), records: methods.size };
      }),
    );
    expect(seen).toEqual({ later: new Set(["EngineStopped"]), records: 0 });
  });

  test.each([
    ["a Defect frame", '{"_tag":"Defect","defect":"The engine failed."}\n', "OutcomeUnknown"],
    ["a line that is no JSON", "garbage\n", "EngineStopped"],
  ] as const)("is gone for two pending calls after %s", async (_, line, read) => {
    const methods: Methods = new Map();
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* standInWith(methods);
        const write = yield* Effect.forkChild(Effect.flip(engine.client["settings set"]({ autostart: true })));
        const reading = yield* Effect.forkChild(Effect.flip(engine.client["settings show"]({})));
        yield* engine.arrived;
        yield* engine.arrived;
        const pending = methods.size;
        yield* engine.line(line);
        return { pending, ended: [yield* Fiber.join(write), yield* Fiber.join(reading)], records: methods.size };
      }),
    );
    expect(seen).toEqual({ pending: 2, ended: [{ _tag: "OutcomeUnknown" }, { _tag: read }], records: 0 });
  });
});

const Entry = Schema.Union([Schema.Struct({ id: Schema.String }), Schema.Struct({ id: Schema.String, state: Schema.Literals(["new", "old"]) })]);

const probe = (effect: "read" | "write") => ({ description: "A probe.", effect, mcp: "none", payload: Schema.Struct({}), error: CatalogError }) as const;

const probes = group(
  action("probe list", { ...probe("read"), success: Schema.Struct({ entries: Schema.Array(Entry) }) }),
  action("probe show", { ...probe("read"), success: Schema.Struct({ state: Schema.Literals(["new", "old"]) }) }),
  action("probe run", { ...probe("write"), success: Schema.Struct({ state: Schema.Literals(["new", "old"]) }) }),
);

const probed = standInOf((socket) => connectCaller(probes)(socket));

const settled = (call: Effect.Effect<unknown, CatalogError>) => Effect.match(call, { onFailure: (error): unknown => ({ refused: error._tag }), onSuccess: (value) => value });

const answeredInTurn = async (calls: ReadonlyArray<readonly [name: string, exit: object]>) => {
  const logs: string[] = [];
  const logger = Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]);
  const answers = await run(
    Effect.gen(function* () {
      const engine = yield* probed;
      return yield* Effect.forEach(calls, ([name, exit]) =>
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(settled(engine.client(name, {})));
          yield* engine.answer(yield* engine.arrived, exit);
          return yield* Fiber.join(call);
        }).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed("no answer") })),
      );
    }).pipe(Effect.provide(logger)),
  );
  return { answers, logs };
};

describe("an interrupt", () => {
  const interrupt = { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: 104 }] };

  test("of the engine is EngineStopped for a read and OutcomeUnknown for a write, and the connection serves the next call", async () => {
    expect(await answeredInTurn([["probe show", interrupt], ["probe run", interrupt], ["probe show", success({ state: "old" })]])).toEqual({
      answers: [{ refused: "EngineStopped" }, { refused: "OutcomeUnknown" }, { state: "old" }],
      logs: [],
    });
  });

  test("of the caller stays an interrupt, and the late answer of the engine reaches nobody", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* probed;
        const read = yield* Effect.forkChild(engine.client("probe show", {}));
        const request = yield* engine.arrived;
        yield* Fiber.interrupt(read);
        const exit = yield* Fiber.await(read);
        yield* engine.answer(request, interrupt);
        const next = yield* Effect.forkChild(settled(engine.client("probe show", {})));
        yield* engine.answer(yield* engine.arrived, success({ state: "old" }));
        return { interrupted: Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause), next: yield* Fiber.join(next) };
      }),
    );
    expect(seen).toEqual({ interrupted: true, next: { state: "old" } });
  });

  test.each([
    ["read", (client: Client): Effect.Effect<unknown, CatalogError> => client["settings show"]({})],
    ["write", (client: Client): Effect.Effect<unknown, CatalogError> => client["settings set"]({ autostart: true })],
  ] as const)("of the caller of a %s reaches the engine before the caller frees its permit", async (_, call) => {
    const seen = await run(
      Effect.gen(function* () {
        const steps: string[] = [];
        const reachesLate = (socket: Socket.Socket): Socket.Socket => ({
          ...socket,
          writer: Effect.map(socket.writer, (writer) => ({
            ...writer,
            write: (chunk) => (String(chunk).includes('"Interrupt"') ? Effect.andThen(Effect.sleep("50 millis"), Effect.andThen(writer.write(chunk), Effect.sync(() => steps.push("engine told")))) : writer.write(chunk)),
          })),
        });
        const engine = yield* standInOf((socket) => connect(reachesLate(socket)));
        const permit = yield* Semaphore.make(1);
        const caller = yield* Effect.forkChild(permit.withPermit(call(engine.client)));
        const request = yield* engine.arrived;
        const next = yield* Effect.forkChild(permit.withPermit(Effect.sync(() => steps.push("next caller"))));
        yield* Fiber.interrupt(caller);
        yield* Fiber.join(next);
        return { steps, ended: (yield* engine.ended) === request.id };
      }),
    );
    expect(seen).toEqual({ steps: ["engine told", "next caller"], ended: true });
  });

  test("inside a call, after the connection has closed, stays an interrupt for the caller", async () => {
    const exit = await run(
      Effect.gen(function* () {
        const { client } = yield* Effect.scoped(standIn);
        return yield* Effect.exit(client["settings show"]({}));
      }),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });
});

describe("an answer from another version", () => {
  test("is read without the fields this version does not know, which a log line names without their values", async () => {
    const entries = [{ id: "a", colour: "secret" }, { id: "b", colour: "secret" }];
    expect(await answeredInTurn([["probe list", success({ entries, total: 71 })], ["probe show", failure({ _tag: "SettingRefused", setting: "autostart", hint: "secret" })]])).toEqual({
      answers: [{ entries: [{ id: "a" }, { id: "b" }] }, { refused: "SettingRefused" }],
      logs: [
        "This copy of OwnMCP does not know these fields in the answer of probe list: colour, total.",
        "This copy of OwnMCP does not know these fields in the answer of probe show: hint.",
      ],
    });
  });

  test("keeps every field of an answer that this version knows, and logs nothing", async () => {
    const entries = [{ id: "a", state: "new" }, { id: "b" }];
    expect(await answeredInTurn([["probe list", success({ entries })]])).toEqual({ answers: [{ entries }], logs: [] });
  });

  test.each([
    ["a value outside the known set", success({ state: "paused" })],
    ["a missing field", success({})],
    ["an unknown error", failure({ _tag: "Oops" })],
  ])("with %s is AnswerUnreadable for a read and OutcomeUnknown for a write, and the connection serves the next call", async (_, exit) => {
    expect(await answeredInTurn([["probe show", exit], ["probe run", exit], ["probe show", success({ state: "old" })]])).toEqual({
      answers: [{ refused: "AnswerUnreadable" }, { refused: "OutcomeUnknown" }, { state: "old" }],
      logs: ["This copy of OwnMCP cannot read the answer of probe show.", "This copy of OwnMCP cannot read the answer of probe run."],
    });
  });

  test("ends its own call alone, and a write that still runs gets its own answer", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* probed;
        const write = yield* Effect.forkChild(settled(engine.client("probe run", {})));
        const running = yield* engine.arrived;
        const read = yield* Effect.forkChild(settled(engine.client("probe show", {})));
        yield* engine.answer(yield* engine.arrived, success({ state: "paused" }));
        const unread = yield* Fiber.join(read);
        yield* engine.answer(running, success({ state: "new" }));
        return { unread, written: yield* Fiber.join(write), sent: engine.sent.map(({ action }) => action) };
      }),
    );
    expect(seen).toEqual({ unread: { refused: "AnswerUnreadable" }, written: { state: "new" }, sent: ["probe run", "probe show"] });
  });
});
