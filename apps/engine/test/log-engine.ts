import { readFileSync } from "node:fs";
import path from "node:path";
import { invalidInputFor } from "@ownmcp.dev/contracts/errors";
import { validateRecipe } from "@ownmcp.dev/format/document";
import { Clock, Duration, Effect, Result, Schema } from "effect";
import { actionTools } from "../src/actions.ts";
import type { Endpoint } from "../src/endpoint.ts";
import { fencedDaemon, runCommand } from "../src/engine.ts";
import { EndpointUnsafe } from "../src/errors.ts";
import { errorWindow } from "../src/log.ts";
import { ShellControl, SupervisorChannel, supervisorChannel } from "../src/supervised.ts";
import { type EngineTool, makeToolbox } from "../src/tools.ts";
import { enrolled, enrolmentOf, fixtureSite, integration, json, platformAt, scriptedLease, sourceWith } from "./platform-engine.ts";

export const secrets = {
  message: "SECRET-MESSAGE-4711",
  field: "SECRET-FIELD-4711",
  search: "SECRET-SEARCH-4711",
  request: "SECRET-REQUEST-4711",
  method: "SECRET-METHOD-4711",
  mcpLine: "SECRET-MCP-LINE-4711",
  rpcLine: "SECRET-RPC-LINE-4711",
  readDefect: "SECRET_READ_4711",
  writeDefect: "SECRET_WRITE_4711",
  end: "SECRET-END-4711",
} as const;

export const long = `first\n${"x".repeat(10_000)}`;

const Labelled = Schema.Struct({ messages: Schema.Array(Schema.Struct({ text: Schema.String, labels: Schema.Record(Schema.String, Schema.Boolean) })) });

const Query = Schema.Struct({ query: Schema.String });

const labelled: EngineTool = {
  definition: { name: "labelled", description: "Answers with a reply that does not fit.", input: Schema.Struct({}), output: Labelled, annotations: { readOnlyHint: true } },
  run: () => Effect.succeed({ value: { messages: [{ text: secrets.message, labels: { [secrets.field]: secrets.message } }] } }),
};

const searched: EngineTool = {
  definition: { name: "searched", description: "Fails on its search text.", input: Query, output: Schema.Struct({}), annotations: { readOnlyHint: true } },
  run: (input) =>
    Schema.decodeUnknownEffect(Query)(input).pipe(
      Effect.mapError(invalidInputFor(undefined)),
      Effect.map(({ query }) => ({ value: new Intl.DateTimeFormat("en", { timeZone: query }).format(0) })),
    ),
};

if (import.meta.main) {
  const [root = "", address = "", end] = process.argv.slice(2);
  const target: Endpoint = JSON.parse(address);
  const site = fixtureSite((request) => {
    if (request.operation === "getConversation") JSON.parse(secrets.readDefect);
    if (request.operation === "sendMessage" && request.body?.includes("unreadable") === true) return json(201, { account: request.account, conversationId: "c-1", token: "t-1" });
    if (request.operation === "sendMessage") JSON.parse(secrets.writeDefect);
    return undefined;
  });
  const fail = () => {
    throw new RangeError(secrets.end);
  };
  const recipe = JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "recipe", "recipe.json"), "utf8"));
  recipe.limits = { ...recipe.limits, classes: { ...recipe.limits.classes, message: { window: "utcWeek", recommended: 1_000, maximum: 1_000 } }, routes: { api: { perMinute: 1_000 }, send: { perMinute: 1_000 } } };
  const recipes = new Map([[integration, Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(recipe))))]]);
  const toolbox = Effect.flatMap(end === "defect" ? Effect.sync(fail) : end === "long" ? Effect.andThen(Effect.logWarning(long), actionTools) : actionTools, (tools) => makeToolbox({ tools: [...tools, labelled, searched] }));
  const daemon = fencedDaemon(toolbox, platformAt(root).place, { target, enrolment: enrolmentOf(sourceWith([enrolled("a")]), scriptedLease(() => Effect.succeed(site.executor)).lease, recipes) });
  if (end === "exception") queueMicrotask(fail);
  if (end === "path" || end === "long path")
    queueMicrotask(() => {
      throw new EndpointUnsafe({ path: end === "path" ? root : long, reason: "is not private" });
    });
  if (end === "rejection") void Promise.resolve().then(fail);
  const real = Clock.Clock.defaultValue();
  const oneWindow: Clock.Clock = {
    currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe(),
    currentTimeMillis: real.currentTimeMillis,
    currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
    currentTimeNanos: real.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: real.monotonicTimeNanos,
    sleep: (duration) => (Duration.toMillis(duration) === errorWindow ? Effect.never : real.sleep(duration)),
  };
  await runCommand(
    Effect.scoped(Effect.flatMap(supervisorChannel, ({ channel, shell }) => daemon.pipe(Effect.provideService(SupervisorChannel, channel), Effect.provideService(ShellControl, shell)))).pipe(Effect.provideService(Clock.Clock, oneWindow)),
    ["daemon"],
    1_000,
  );
}
