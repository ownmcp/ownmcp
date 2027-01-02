import { writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BunServices } from "@effect/platform-bun";
import { actionCommands } from "@ownmcp.dev/actions/cli";
import { actions } from "@ownmcp.dev/actions/registry";
import { errorMeta } from "@ownmcp.dev/contracts/errors";
import type { Binding, Call, ReplayCase } from "@ownmcp.dev/format/cases";
import { type CompiledRecipe, rolesOf } from "@ownmcp.dev/format/document";
import { checkDirectory } from "@ownmcp.dev/format/directory";
import { continuationOf, runCase } from "@ownmcp.dev/format/replay";
import { Console, Effect, Option, type Schema } from "effect";
import { Command } from "effect/cli";
import { recorded } from "../../../packages/core/test/recorded.ts";
import type { Enrolled } from "../src/accounts.ts";
import type { Endpoint } from "../src/endpoint.ts";
import { generationOf } from "../src/offered.ts";
import { refusalLine } from "../src/recipes.ts";
import { callerOver } from "../src/rpc.ts";
import { connect } from "../src/transport.ts";
import { open, row, scratch, script, verdict } from "./harness.ts";
import { enrolmentOf, grantOver, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "./platform-engine.ts";

type Json = Schema.Json;

const isObject = (value: Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const device = "device-1";

const profile = "default";

const callsAtOnce = 4;

const faces = ["assistant", "command"] as const;

type Face = (typeof faces)[number];

type Answer = ({ readonly result: Json } | { readonly error: unknown }) & { readonly card?: boolean };

type Answered = Answer & { readonly write?: unknown };

type Run = { readonly calls: ReadonlyArray<Answered>; readonly sent: number; readonly strays: ReadonlyArray<string> };

type CaseRun = { readonly name: string; readonly face: Face; readonly expected: Run; readonly observed: Run };

const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown => keys.reduce<unknown>((held, key) => (typeof held === "object" && held !== null ? Reflect.get(held, key) : undefined), value);

export const nameOf = ({ tool, id }: ReplayCase) => `${tool}/${id}`;

export const notReachable = "not reachable in the engine, https://github.com/ownmcp/ownmcp/issues/556";

export const reachable = ({ binding, then = [] }: ReplayCase) => [binding, ...then.map((step) => step.binding)].every((bound) => (bound?.generation ?? 0) === 0);

const rebound = (binding: Binding | undefined, account: string, generation: number): Binding => ({ ...binding, account, device, generation });

const reissued = (continuation: string, from: Binding | undefined, to: Binding) => {
  const [operation = "", , payload = ""] = continuation.split(":");
  const state: Json = JSON.parse(decodeURIComponent(payload));
  if (!isObject(state) || state["account"] !== (from?.account ?? "") || state["device"] !== (from?.device ?? "") || state["generation"] !== (from?.generation ?? 0)) return continuation;
  return continuationOf(operation, JSON.stringify({ ...state, account: to.account, device: to.device, generation: to.generation }));
};

const boundTo = (recipe: CompiledRecipe, replayCase: ReplayCase, account: string): ReplayCase => {
  const binding = rebound(replayCase.binding, account, generationOf(recipe));
  const { continuation } = replayCase;
  return { ...replayCase, binding, ...(continuation === undefined ? {} : { continuation: reissued(continuation, replayCase.binding, binding) }) };
};

const stepsOf = ({ tool, input, continuation, then = [] }: ReplayCase): ReadonlyArray<Pick<Call, "tool" | "input" | "continuation" | "follow">> => [{ tool, input, ...(continuation === undefined ? {} : { continuation }) }, ...then];

const enrolledAs = (recipe: CompiledRecipe, account: string, { binding }: ReplayCase): Enrolled => {
  const subject = binding?.subject;
  return { account, integration: recipe.document.id, connection: 1, paused: false, folder: undefined, bindings: subject === undefined ? [] : [...recipe.origins.keys()].map((origin) => ({ origin, subject })) };
};

const isWrite = (recipe: CompiledRecipe, tool: string) => {
  const task = recipe.document.tools[tool]?.task;
  return task !== undefined && rolesOf(task).some(([, id]) => recipe.operations.get(id)?.declaration.effect === "write");
};

const viewed = ({ document }: CompiledRecipe, tool: string) => {
  const task = document.tools[tool]?.task;
  const last = task?.kind === "single" ? task.operation : task?.kind === "lookupThenRead" ? task.read : undefined;
  const entity = last === undefined ? undefined : document.operations[last]?.output.entity;
  return entity !== undefined && Object.hasOwn(document.views ?? {}, entity);
};

const expectedOf = async (recipe: CompiledRecipe, face: Face, bound: ReplayCase): Promise<Run> => {
  const { calls } = await Effect.runPromise(runCase(recipe, bound));
  const steps = stepsOf(bound);
  return {
    calls: calls.map(({ outcome, write }, index) => ({
      ...(outcome._tag === "result" ? { result: outcome.value } : { error: outcome.error }),
      ...(face === "assistant" ? { card: outcome._tag === "result" && viewed(recipe, steps[index]?.tool ?? bound.tool) } : {}),
      ...(write === undefined ? {} : { write }),
    })),
    sent: bound.exchanges.length,
    strays: [],
  };
};

type Sent = { readonly tool: string; readonly account: string; readonly input: Schema.JsonObject; readonly intentId?: string };

type Caller = { readonly send: (call: Sent) => Promise<Answer>; readonly stateOf: (write: Pick<Sent, "tool" | "account">) => Promise<unknown> };

const inputOf = (given: Json | undefined, continuation: Json | undefined): Schema.JsonObject => ({ ...(isObject(given) ? given : {}), ...(continuation === undefined ? {} : { continuation }) });

const assistantAt = (client: Awaited<ReturnType<typeof mcpAt>>): Caller => ({
  send: async ({ tool, input, ...controls }) => {
    const reply = await client.called(tool, { ...input, ...controls });
    const error = at(reply, "result", "_meta", errorMeta, "class") ?? reply.error;
    return { ...(error === undefined ? { result: reply.result?.["structuredContent"] ?? null } : { error }), card: at(reply, "result", "_meta", "ownmcp/card") !== undefined };
  },
  stateOf: async ({ tool, account }) => at(await client.called("ownmcp_attempt_list", { tool, account, limit: 1 }), "result", "structuredContent", "attempts", "0", "state"),
});

const commandAt = (target: Endpoint, inputs: string): Caller => {
  const call = (name: string, input: unknown) =>
    Effect.scoped(
      Effect.gen(function* () {
        const duplex = yield* connect(target);
        if (duplex === "absent") return yield* Effect.die(new Error("The daemon does not listen."));
        return yield* (yield* callerOver(duplex, actions, "command"))(name, input);
      }),
    );
  const program = Command.runWith(Command.make("ownmcp").pipe(Command.withSubcommands(actionCommands(actions, call))), { version: "0.0.0" });
  const printed = async (args: ReadonlyArray<string>): Promise<Json> => {
    const lines: Array<string> = [];
    const console: Console.Console = { ...globalThis.console, log: (line: string) => void lines.push(line), error: () => undefined };
    await Effect.runPromiseExit(program([...args, "--json"]).pipe(Effect.provideService(Console.Console, console), Effect.provide(BunServices.layer)));
    return JSON.parse(lines.join("\n"));
  };
  return {
    send: async ({ tool, account, input, intentId }) => {
      const file = path.join(inputs, `${account}.json`);
      writeFileSync(file, JSON.stringify(input));
      const output = await printed(["tool", "call", "--tool", tool, "--account", account, "--input", file, ...(intentId === undefined ? [] : ["--intent-id", intentId])]);
      return isObject(output) && output["result"] !== undefined ? { result: output["result"] } : { error: at(output, "error", "_tag") };
    },
    stateOf: async ({ tool, account }) => at(await printed(["attempt", "list", "--tool", tool, "--account", account, "--limit", "1"]), "attempts", "0", "state"),
  };
};

export const runThroughEngine = async (recipe: CompiledRecipe, cases: ReadonlyArray<ReplayCase>, made: () => string) => {
  const [root, inputs] = [made(), made()];
  const integration = recipe.document.id;
  const planned = cases.flatMap((replayCase, index) => faces.map((face) => ({ face, name: nameOf(replayCase), bound: boundTo(recipe, replayCase, `${face}-${index}`), account: `${face}-${index}` })));
  const sites = new Map(planned.map(({ account, bound }) => [account, recorded(bound)]));
  const accounts = [...sites.keys()];
  await seedAccounts(root, accounts);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: profile, desktopControl: false }] }));
  const target = testEndpoint(inputs);
  const source = sourceWith(planned.map(({ account, bound }) => enrolledAs(recipe, account, bound)));
  const { lease } = scriptedLease((account) => Effect.fromOption(Option.map(Option.fromUndefinedOr(sites.get(account)), ({ executor }) => executor)).pipe(Effect.orDie));
  const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(source, lease, new Map([[integration, recipe]])));
  try {
    await daemon.announced;
    await grantOver(target, {
      principal: { entry: "stdio", profile },
      selection: { kind: "allAccounts", defaultLevel: "readWrite" },
      newTools: "level",
      known: [],
      entries: accounts.map((account) => ({ kind: "account", account, integration, level: "readWrite", exceptions: [] })),
    });
    const client = await mcpAt(target, profile);
    const callers: { readonly [F in Face]: Caller } = { assistant: assistantAt(client), command: commandAt(target, inputs) };
    const run = async ({ face, account, bound }: (typeof planned)[number]): Promise<Run> => {
      const calls: Array<Answered> = [];
      let followed: Json | undefined;
      for (const [index, step] of stepsOf(bound).entries()) {
        const tool = step.tool ?? bound.tool;
        const writes = isWrite(recipe, tool);
        const input = inputOf(step.input ?? bound.input, step.follow === true ? followed : step.continuation);
        const answer = await callers[face].send({ tool, account, input, ...(writes ? { intentId: `${account}-${index}` } : {}) });
        followed = "result" in answer && isObject(answer.result) ? answer.result["continuation"] : undefined;
        calls.push({ ...answer, ...(writes ? { write: await callers[face].stateOf({ tool, account }) } : {}) });
      }
      const site = sites.get(account);
      return { calls, sent: site?.sent().length ?? 0, strays: site?.strays() ?? [] };
    };
    const runs = new Map<string, Run>();
    const waiting = [...planned];
    await Promise.all(
      Array.from({ length: callsAtOnce }, async () => {
        for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) runs.set(next.account, await run(next));
      }),
    );
    const listed = await client.listed();
    client.close();
    return {
      hidden: Object.keys(recipe.document.tools).filter((tool) => !listed.includes(tool)),
      runs: await Promise.all(planned.map(async ({ name, face, account, bound }): Promise<CaseRun> => ({ name, face, expected: await expectedOf(recipe, face, bound), observed: runs.get(account) ?? { calls: [], sent: 0, strays: [] } }))),
    };
  } finally {
    await daemon.stop();
  }
};

export const casesIn = async (directory: string) => {
  const { recipe, cases, refusals } = await Effect.runPromise(checkDirectory(directory).pipe(Effect.provide(BunServices.layer)));
  if (recipe === undefined || cases === undefined || refusals.length > 0) throw new Error([`${directory} holds no recipe with replay cases.`, ...refusals.map(refusalLine)].join("\n"));
  return { recipe, cases: cases.cases };
};

if (import.meta.main) {
  await script(async () => {
    const [directory] = process.argv.slice(2);
    if (directory === undefined) throw new Error("usage: bun run test:recipe <recipe directory>");
    const { recipe, cases } = await casesIn(directory);
    const { hidden, runs } = await runThroughEngine(recipe, cases.filter(reachable), () => scratch("recipe-cases"));
    await row("an assistant sees every tool of the recipe", async () => verdict(hidden.length === 0, `hidden: ${hidden.join(", ")}`));
    for (const { name, face, expected, observed } of runs) await row(`${name} for the ${face}`, async () => verdict(isDeepStrictEqual(observed, expected), `${JSON.stringify(observed)}, recipe test gives ${JSON.stringify(expected)}`));
    for (const replayCase of cases.filter((replayCase) => !reachable(replayCase))) await row(nameOf(replayCase), async () => open(notReachable));
  });
}
