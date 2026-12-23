import { describe, expect, test } from "bun:test";
import { CatalogError } from "@ownmcp/contracts/errors";
import { Effect, Fiber, Option, Queue, Schema, type Scope, Stream } from "effect";
import { RpcGroup } from "effect/rpc";
import { Socket } from "effect/socket";
import { connect, connectCaller, type Methods } from "./client.ts";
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
export type AHandlerWithAWrongReturnTypeIsRefused = Holds<[() => Effect.Effect<{ readonly autostart: "yes" }>] extends [SettingsSet] ? false : true>;
export type AHandlerWithTheDeclaredReturnTypeIsAccepted = Holds<[() => Effect.Effect<{ readonly autostart: boolean }>] extends [SettingsSet] ? true : false>;

type Sent = { readonly id: string | number; readonly action: string; readonly input: unknown };

const RequestLine = Schema.fromJsonString(Schema.Struct({ _tag: Schema.String, id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])), tag: Schema.optionalKey(Schema.String), payload: Schema.optionalKey(Schema.Unknown) }));

const encoder = new TextEncoder();

const success = (value: unknown) => ({ _tag: "Success", value });
const failure = (error: unknown) => ({ _tag: "Failure", cause: [{ _tag: "Fail", error }] });

const standInOf = <C>(open: (socket: Socket.Socket) => Effect.Effect<C, never, Scope.Scope>) =>
  Effect.gen(function* () {
    const up = new TransformStream<Uint8Array, Uint8Array>();
    const down = new TransformStream<Uint8Array, Uint8Array>();
    const writer = down.writable.getWriter();
    const sent: Sent[] = [];
    const pong = Effect.promise(() => writer.write(encoder.encode('{"_tag":"Pong"}\n')));
    const arrivals = yield* Queue.unbounded<Sent>();
    yield* Stream.fromReadableStream({ evaluate: () => up.readable, onError: (error) => error }).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.flatMap(Schema.decodeUnknownEffect(RequestLine)(line), (message) => {
          if (message._tag === "Ping") return pong;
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
      answer: (request: Sent, exit: object) => line(`${JSON.stringify({ _tag: "Exit", requestId: request.id, exit })}\n`),
      line,
      cut: Effect.promise(() => writer.close()),
      ended: Effect.promise(() => writer.closed.then(() => "closed by the engine", () => "ended by the client")),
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
        const engine = yield* answering(() => success({ autostart: true }));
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
        const engine = yield* answering(() => success({ autostart: true }));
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

  test("reports an output outside its schema as an unknown outcome", async () => {
    const error = await run(answering(() => success({ autostart: "yes" })).pipe(Effect.flatMap(({ client }) => Effect.flip(client["settings show"]({})))));
    expect(error).toEqual({ _tag: "OutcomeUnknown" });
  });
});

const failures = {
  "a cut connection": (engine: Effect.Success<typeof standIn>) => engine.cut,
  "a line that is no JSON": (engine: Effect.Success<typeof standIn>) => engine.line("garbage\n"),
  "a success outside its schema": (engine: Effect.Success<typeof standIn>, first: Sent) => engine.answer(first, success({ autostart: "yes" })),
  "a success with a field outside its schema": (engine: Effect.Success<typeof standIn>, first: Sent) => engine.answer(first, success({ autostart: true, theme: "dark" })),
  "a tagged failure outside its schema": (engine: Effect.Success<typeof standIn>, first: Sent) => engine.answer(first, failure({ _tag: "Oops" })),
} as const;

describe("a client with two calls in flight", () => {
  test.each(Object.keys(failures) as (keyof typeof failures)[])("ends both in OutcomeUnknown after %s, sends no request again, and a new connection serves a fresh request", async (name) => {
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* standIn;
        const write = yield* Effect.forkChild(Effect.flip(engine.client["settings set"]({ autostart: true })));
        const first = yield* engine.arrived;
        const read = yield* Effect.forkChild(Effect.flip(engine.client["settings show"]({})));
        yield* engine.arrived;
        yield* failures[name](engine, first);
        const ended = [yield* Fiber.join(write), yield* Fiber.join(read)];
        const fresh = yield* answering(() => success({ autostart: false }));
        return { ended, sent: engine.sent.map(({ action }) => action), fresh: yield* fresh.client["settings show"]({}) };
      }),
    );
    expect(seen).toEqual({ ended: [{ _tag: "OutcomeUnknown" }, { _tag: "OutcomeUnknown" }], sent: ["settings set", "settings show"], fresh: { autostart: false } });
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
    expect(seen).toEqual({ later: new Set(["OutcomeUnknown"]), records: 0 });
  });

  test.each([
    ["a Defect frame", '{"_tag":"Defect","defect":"The engine failed."}\n'],
    ["a line that is no JSON", "garbage\n"],
  ])("is gone for two pending calls after %s", async (_, line) => {
    const methods: Methods = new Map();
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* standInWith(methods);
        const write = yield* Effect.forkChild(Effect.flip(engine.client["settings set"]({ autostart: true })));
        const read = yield* Effect.forkChild(Effect.flip(engine.client["settings show"]({})));
        yield* engine.arrived;
        yield* engine.arrived;
        const pending = methods.size;
        yield* engine.line(line);
        return { pending, ended: [yield* Fiber.join(write), yield* Fiber.join(read)], records: methods.size };
      }),
    );
    expect(seen).toEqual({ pending: 2, ended: [{ _tag: "OutcomeUnknown" }, { _tag: "OutcomeUnknown" }], records: 0 });
  });
});

const probes = group(action("probe run", { description: "Runs a probe.", effect: "write", mcp: "none", payload: Schema.Struct({ n: Schema.Number }), success: Schema.Struct({ n: Schema.Number }), error: CatalogError }));

describe("a caller of a declaration group other than the product", () => {
  test("ends both calls in flight in OutcomeUnknown when one reply is outside the schema of its own group, closes that connection and sends no later call on it, one made at once by a failed caller included", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const engine = yield* standInOf((socket) => connectCaller(probes)(socket));
        const first = yield* Effect.forkChild(
          Effect.flip(engine.client("probe run", { n: 1 })).pipe(Effect.flatMap((failure) => Effect.map(Effect.flip(engine.client("probe run", { n: 3 })).pipe(Effect.timeoutOption("5 seconds")), (chained) => [failure, chained]))),
        );
        const arrived = yield* engine.arrived;
        const second = yield* Effect.forkChild(Effect.flip(engine.client("probe run", { n: 2 })));
        yield* engine.arrived;
        yield* engine.answer(arrived, success({ n: "one" }));
        const ended = [yield* Fiber.join(first), yield* Fiber.join(second)];
        const connection = yield* engine.ended.pipe(Effect.timeoutOption("5 seconds"));
        const later = yield* Effect.flip(engine.client("probe run", { n: 4 })).pipe(Effect.timeoutOption("5 seconds"));
        return { ended, connection, later, sent: engine.sent.map(({ action, input }) => [action, input]) };
      }),
    );
    expect(seen).toEqual({
      ended: [[{ _tag: "OutcomeUnknown" }, Option.some({ _tag: "OutcomeUnknown" })], { _tag: "OutcomeUnknown" }],
      connection: Option.some("ended by the client"),
      later: Option.some({ _tag: "OutcomeUnknown" }),
      sent: [
        ["probe run", { n: 1 }],
        ["probe run", { n: 2 }],
      ],
    });
  });
});
