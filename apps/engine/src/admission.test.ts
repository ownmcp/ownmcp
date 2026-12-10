import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { AttemptRecord } from "@ownmcp/core/attempt";
import type { Grant, Level } from "@ownmcp/contracts/grant";
import type { CurrentTool } from "@ownmcp/core/grant";
import type { ToolDefinition } from "@ownmcp/core/tool";
import type { EngineTool } from "./tools.ts";
import { Effect, Layer, Option, Ref, Result, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { actionTools, platformToolOf } from "./actions.ts";
import { Accounts, admit, layerNoAccounts, PlatformDispatch, PlatformTools, WriteJournal } from "./admission.ts";
import { layerProfiles, Principal, Profiles } from "./profiles.ts";
import { ShellControl } from "./supervised.ts";

const list: CurrentTool = { name: "site_messages_list", effect: "read", integration: "site" };
const send: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };
const post: CurrentTool = { name: "site_message_post", effect: "write", integration: "site" };

const definitionOf = ({ name, effect }: CurrentTool): ToolDefinition =>
  effect === "read"
    ? { name, description: name, input: Schema.Struct({}), output: Schema.Struct({}), annotations: { readOnlyHint: true } }
    : { name, description: name, input: Schema.Struct({}), output: Schema.Struct({}), annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } };

const committed: AttemptRecord = { state: "committed", receipt: "r-1", value: { id: "m-1" }, continuation: { read: list.name, id: "m-1" } };

const grantOf = (profile: string, level: Level): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel: level }, tools: { kind: "all" }, entries: [] });

const store = () => {
  const file = path.join(scratch("admission"), "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true }] }));
  return file;
};

const outcome = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error): A | string => error._tag, onSuccess: (value): A | string => value });

const engine = Effect.gen(function* () {
  const dispatched: string[] = [];
  let lookups = 0;
  const current = yield* Ref.make<ReadonlyArray<CurrentTool>>([list, send, post]);
  const seams = Layer.mergeAll(
    Layer.succeed(Accounts)({ current: Effect.succeed([{ account: "a1", integration: "site" }]) }),
    Layer.succeed(PlatformTools)({ current: Ref.get(current) }),
    Layer.succeed(WriteJournal)({
      find: (authority, intentId) =>
        Effect.sync(() => {
          lookups += 1;
          return authority.tool === send.name && intentId === "k1" ? Option.some(committed) : Option.none();
        }),
    }),
    Layer.succeed(PlatformDispatch)({
      dispatch: (authority) =>
        Effect.sync(() => {
          dispatched.push(authority.tool);
          return { sent: authority.tool };
        }),
    }),
  );
  const { listTool, sendTool, postTool } = yield* Effect.provide(Effect.all({ listTool: platformToolOf(definitionOf(list)), sendTool: platformToolOf(definitionOf(send)), postTool: platformToolOf(definitionOf(post)) }), seams);
  const call = (profile: Option.Option<string>, tool: EngineTool, input: Schema.Json) => Effect.map(Effect.result(tool.run(input).pipe(Effect.provideService(Principal, profile), Effect.provide(seams))), outcome);
  const admitted = (profile: string, name: string, input: Schema.Json) =>
    Effect.map(Effect.result(admit(name, input).pipe(Effect.provideService(Principal, Option.some(profile)), Effect.provide(seams))), (result) => Result.match(result, { onFailure: (error) => error._tag, onSuccess: (value) => value._tag }));
  const grant = (profile: string, level: Level) => Effect.flatMap(Profiles, (profiles) => profiles.setGrant(grantOf(profile, level)));
  return { listTool, sendTool, postTool, call, admitted, grant, current, dispatched, lookups: () => lookups };
});

const run = <A, E>(program: Effect.Effect<A, E>) => Effect.runPromise(Effect.provide(program, layerProfiles(store())));

describe("platform admission", () => {
  test("a read is answered while granted, and after a reduction to none it is unlisted and reaches no handler", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { listTool, call, admitted, grant, dispatched } = yield* engine;
        yield* grant("default", "readWrite");
        const granted = yield* call(Option.some("default"), listTool, { account: "a1" });
        yield* grant("default", "none");
        return { granted, admission: yield* admitted("default", list.name, { account: "a1" }), reduced: yield* call(Option.some("default"), listTool, { account: "a1" }), dispatched: [...dispatched] };
      }),
    );
    expect(seen).toEqual({ granted: { sent: list.name }, admission: "Unlisted", reduced: "GrantDenied", dispatched: [list.name] });
  });

  test("a write is checked against the grant of the calling profile, and a call without a profile is denied", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { sendTool, call, grant, dispatched } = yield* engine;
        yield* grant("default", "readWrite");
        yield* grant("work", "read");
        return {
          work: yield* call(Option.some("work"), sendTool, { account: "a1", text: "hi" }),
          owner: yield* call(Option.some("default"), sendTool, { account: "a1", text: "hi" }),
          unnamed: yield* call(Option.none(), sendTool, { account: "a1" }),
          dispatched: [...dispatched],
        };
      }),
    );
    expect(seen).toEqual({ work: "GrantDenied", owner: { sent: send.name }, unnamed: "GrantDenied", dispatched: [send.name] });
  });

  test("an equal write, a changed write, an unused id and an alias after a reduction to read get one answer and touch no record (rows 1419, 1421)", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { sendTool, postTool, call, grant, dispatched, lookups } = yield* engine;
        yield* grant("default", "readWrite");
        const replayed = yield* call(Option.some("default"), sendTool, { account: "a1", intentId: "k1", text: "hi" });
        const before = { lookups: lookups(), dispatched: dispatched.length };
        yield* grant("default", "read");
        const answers = [
          yield* call(Option.some("default"), sendTool, { account: "a1", intentId: "k1", text: "hi" }),
          yield* call(Option.some("default"), sendTool, { account: "a1", intentId: "k1", text: "changed" }),
          yield* call(Option.some("default"), sendTool, { account: "a1", intentId: "k9", text: "hi" }),
          yield* call(Option.some("default"), postTool, { account: "a1", intentId: "k1", text: "hi" }),
        ];
        return { replayed, before, answers, lookupsAfter: lookups() - before.lookups, dispatchedAfter: dispatched.length - before.dispatched };
      }),
    );
    expect(seen).toEqual({
      replayed: committed,
      before: { lookups: 1, dispatched: 0 },
      answers: ["GrantDenied", "GrantDenied", "GrantDenied", "GrantDenied"],
      lookupsAfter: 0,
      dispatchedAfter: 0,
    });
  });

  test("a tool retired from the current list is unlisted on the next call and reaches no handler", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { listTool, call, admitted, grant, current, dispatched } = yield* engine;
        yield* grant("default", "readWrite");
        const before = yield* call(Option.some("default"), listTool, { account: "a1" });
        yield* Ref.set(current, [send, post]);
        return { before, admission: yield* admitted("default", list.name, { account: "a1" }), after: yield* call(Option.some("default"), listTool, { account: "a1" }), dispatched: [...dispatched] };
      }),
    );
    expect(seen).toEqual({ before: { sent: list.name }, admission: "Unlisted", after: "GrantDenied", dispatched: [list.name] });
  });

  test("the engine without a connected account refuses every platform call before a request, with or without an intent id", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const dispatched: string[] = [];
        const services = Layer.merge(layerNoAccounts, Layer.succeed(PlatformDispatch)({ dispatch: (authority) => Effect.sync(() => dispatched.push(authority.tool)).pipe(Effect.as({})) }));
        const tools = yield* Effect.provide(Effect.all([platformToolOf(definitionOf(send)), platformToolOf(definitionOf(list))]), services);
        yield* (yield* Profiles).setGrant(grantOf("default", "readWrite"));
        const call = (tool: EngineTool, input: Schema.Json) => Effect.map(Effect.result(tool.run(input).pipe(Effect.provideService(Principal, Option.some("default")))), outcome);
        const [sendTool, listTool] = tools;
        return {
          answers: [yield* call(sendTool, { account: "a1", text: "hi" }), yield* call(sendTool, { account: "a1", intentId: "k1", text: "hi" }), yield* call(listTool, { account: "a1" })],
          dispatched,
        };
      }),
    );
    expect(seen).toEqual({ answers: ["GrantDenied", "GrantDenied", "GrantDenied"], dispatched: [] });
  });

  test("local management actions keep running for a profile whose grant covers no account", async () => {
    const shell = { autostart: Effect.succeed(false), setAutostart: (enabled: boolean) => Effect.succeed(enabled) };
    const local = (name: string) => {
      const tool = actionTools.find((held) => held.definition.name === name);
      if (tool === undefined) throw new Error(`No local tool is named ${name}.`);
      return tool;
    };
    const seen = await run(
      Effect.gen(function* () {
        const grant = yield* (yield* Profiles).grant("default");
        const answer = (name: string, input: Schema.Json) =>
          Effect.map(Effect.result(local(name).run(input).pipe(Effect.provideService(Principal, Option.some("default")), Effect.provideService(ShellControl, shell))), outcome);
        return { closed: grant.selection.kind === "namedAccounts" && grant.entries.length === 0, set: yield* answer("ownmcp_settings_set", { autostart: true }), show: yield* answer("ownmcp_settings_show", {}) };
      }),
    );
    expect(seen).toEqual({ closed: true, set: { autostart: true }, show: { autostart: false } });
  });
});
