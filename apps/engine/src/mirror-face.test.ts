import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp/contracts/grant";
import { MirrorAnswers } from "@ownmcp/core/mirror-answers";
import { Unicode } from "@ownmcp/mirror/unicode";
import { Context, Effect, Layer, Ref, Result, type Schema, type Scope } from "effect";
import { type Enrolled, layerAccounts } from "./accounts.ts";
import { platformToolOf } from "./actions.ts";
import { layerPlatformDispatcher, platformDefinitions } from "./dispatch.ts";
import { actingAs, layerProfiles, owner, Principal, Profiles } from "./profiles.ts";
import { layerSettings, SettingsStores } from "./settings.ts";
import { setSchedule } from "./settings-actions.ts";
import type { EngineTool } from "./tools.ts";
import { unicode } from "../test/mirror-start.ts";
import { enrolled, enrolmentOf, fixtureSite, json, platformAt, scriptedLease, seedAccounts, storeRows } from "../test/platform-engine.ts";

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const installation = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-mirror-face-"));
  directories.push(directory);
  return directory;
};

const grantOf = (selection: Grant["selection"]): Grant => ({ principal: { entry: "stdio", profile: "default" }, selection, tools: { kind: "all" }, entries: [] });

const profile = actingAs("default");

const counted = (looked: () => void) =>
  Layer.effect(MirrorAnswers)(
    Effect.gen(function* () {
      const inner = yield* MirrorAnswers;
      return MirrorAnswers.of({ ...inner, get: (account, entity, key) => Effect.andThen(Effect.sync(looked), inner.get(account, entity, key)) });
    }),
  );

const composed = Effect.gen(function* () {
  const root = installation();
  yield* Effect.promise(() => seedAccounts(root));
  const reads: Array<string> = [];
  const site = fixtureSite((request) => {
    if (request.operation !== "getConversation") return undefined;
    const id = new URL(request.url).pathname.split("/").at(-1) ?? "";
    reads.push(id);
    return id === "old-4" ? json(200, { account: request.account, conversation: { id: "c-4", title: "Max and Ada", legacyId: "old-4", messages: [] } }) : undefined;
  });
  const { lease } = scriptedLease(() => Effect.succeed(site.executor));
  let lookups = 0;
  const services = yield* Layer.build(
    layerPlatformDispatcher.pipe(
      Layer.provideMerge(Layer.mergeAll(layerAccounts, layerSettings)),
      Layer.provideMerge(
        counted(() => {
          lookups += 1;
        }),
      ),
      Layer.provideMerge(Layer.merge(platformAt(root).platform, enrolmentOf(Ref.makeUnsafe<ReadonlyArray<Enrolled>>([enrolled("a")]), lease))),
      Layer.provide(Layer.succeed(Unicode)(unicode)),
    ),
  );
  const tools = new Map<string, EngineTool>();
  for (const definition of yield* Effect.provideContext(platformDefinitions, services)) tools.set(definition.name, yield* Effect.provideContext(platformToolOf(definition), services));
  const read = (id: string) =>
    Effect.suspend(() => {
      const tool = tools.get("get_conversation");
      if (tool === undefined) return Effect.die(new Error("No platform tool is named get_conversation."));
      const input: Schema.Json = { account: "a", id };
      return Effect.map(Effect.result(Effect.provideService(tool.run(input), Principal, profile)), (result) => (Result.isSuccess(result) ? "answered" : result.failure._tag));
    });
  const send = (conversation: string) =>
    Effect.suspend(() => {
      const tool = tools.get("send_message");
      if (tool === undefined) return Effect.die(new Error("No platform tool is named send_message."));
      const input: Schema.Json = { account: "a", conversation, text: "hi", intentId: `i-${conversation}` };
      return Effect.map(Effect.result(Effect.provideService(tool.run(input), Principal, profile)), (result) => (Result.isSuccess(result) ? "sent" : result.failure._tag));
    });
  const grant = (granted: Grant) => Effect.flatMap(Profiles, (profiles) => profiles.setGrant(granted));
  const settings = Context.get(services, SettingsStores);
  const closed = Effect.gen(function* () {
    const expectedRevision = yield* settings.use("a", (stores) => Effect.map(stores.schedule.show("a"), ({ revision }) => revision));
    const never = { weekdays: ["monday"], start: "00:00", end: "00:01", zone: "Etc/UTC", interval: 52, anchor: "2000-01-03" } as const;
    return yield* Effect.provideContext(setSchedule({ account: "a", rules: [{ rule: { ...never, weekdays: [...never.weekdays] } }], on: true, expectedRevision }), Context.add(services, Principal, owner));
  });
  const stored = () => storeRows(root, "a", "SELECT id FROM entity WHERE kind = 'conversation' ORDER BY id");
  return { read, send, grant, closed, stored, reads: () => [...reads], lookups: () => lookups, requests: () => site.requests().filter((operation) => operation === "getConversation").length };
});

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) => {
  const root = installation();
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
  return Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(layerProfiles(path.join(root, "profiles.json")))));
};

describe("a recipe read with a mirror rule through the platform tool", () => {
  test("a profile whose grant was revoked gets GrantDenied for an entry the mirror holds fresh, and the call looks up no stored answer", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { read, grant, lookups, requests } = yield* composed;
        yield* grant(grantOf({ kind: "allAccounts", defaultLevel: "readWrite" }));
        const live = yield* read("c-1");
        const stored = yield* read("c-1");
        const before = { lookups: lookups(), requests: requests() };
        yield* grant(grantOf({ kind: "namedAccounts" }));
        const revoked = yield* read("c-1");
        return { live, stored, before, revoked, lookups: lookups() - before.lookups, requests: requests() - before.requests };
      }),
    );
    expect(seen).toEqual({ live: "answered", stored: "answered", before: { lookups: 2, requests: 1 }, revoked: "GrantDenied", lookups: 0, requests: 0 });
  });

  test("a read by a legacy id stores nothing, so after a write to the conversation the next read by that id reaches the platform", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { read, send, grant, stored, reads } = yield* composed;
        yield* grant(grantOf({ kind: "allAccounts", defaultLevel: "readWrite" }));
        yield* read("old-4");
        yield* read("c-4");
        yield* read("c-4");
        const sent = yield* send("c-4");
        const legacy = yield* read("old-4");
        return { sent, legacy, reads: reads(), stored: stored() };
      }),
    );
    expect(seen).toEqual({ sent: "sent", legacy: "answered", reads: ["old-4", "c-4", "old-4"], stored: [] });
  });

  test("an entry the mirror holds fresh is answered outside the account's schedule, and an entry it does not hold is refused", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { read, grant, closed, requests } = yield* composed;
        yield* grant(grantOf({ kind: "allAccounts", defaultLevel: "readWrite" }));
        yield* read("c-1");
        yield* closed;
        const sent = requests();
        return { held: yield* read("c-1"), missing: yield* read("c-2"), requests: requests() - sent };
      }),
    );
    expect(seen).toEqual({ held: "answered", missing: "OutsideSchedule", requests: 0 });
  });
});
