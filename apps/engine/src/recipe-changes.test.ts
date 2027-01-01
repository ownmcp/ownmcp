import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { LimitShown } from "@ownmcp.dev/contracts/settings";
import { type Executor, ReplyLost } from "@ownmcp.dev/core/executor";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Clock, Duration, Effect, Schema } from "effect";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { savedNewTools } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureRecipe, fixtureSite, integration, mcpAt, scriptedLease } from "../test/platform-engine.ts";
import { changesOf, described, renamed, withTool } from "../test/recipe-changes.ts";
import { answerOf, assistantAt, closeAll, enrolmentWith, gate, grantedIn, inRegistry, joinedIn, startedOn, until } from "../test/registered-accounts.ts";
import { freshSelector, registryFile } from "./account-registry.ts";

afterEach(closeAll);

const decodeLimits = Schema.decodeUnknownSync(Schema.toType(LimitShown));

const unknownTool = -32602;

type World = { readonly root: string; readonly account: string };

const worldOf = async (label: string): Promise<World> => {
  const root = scratch(`recipe-changes-${label}`);
  const [account = ""] = await joinedIn(root, 1);
  grantedIn(root, { [account]: "readWrite" });
  return { root, account };
};

const engineOn = async ({ root, account }: World, executor: Executor, installed: CompiledRecipe = fixtureRecipe, acquired: () => Effect.Effect<void> = () => Effect.void, clock?: Clock.Clock) => {
  const changes = changesOf(clock);
  const renewals: Array<ReadonlyArray<string>> = [];
  const { lease } = scriptedLease(() => Effect.as(acquired(), executor));
  const renew: typeof lease.renew = (accounts, change) => Effect.sync(() => (renewals.push(accounts), change?.()));
  const { target, stop } = await startedOn(root, enrolmentWith({ ...lease, renew }, new Map([[integration, installed]])), changes.follow);
  const byOwner = (tool: string, input: Schema.JsonObject = {}, intentId?: string) => answerOf(actionOver(target, "tool call", { tool, account, input, ...(intentId === undefined ? {} : { intentId }) }));
  const { outcome, listed } = await assistantAt(target);
  const byAssistant = (tool: string, input: Schema.JsonObject = {}, intentId?: string) => outcome(tool, { account, ...input, ...(intentId === undefined ? {} : { intentId }) });
  const spent = async () => Object.fromEntries(decodeLimits(await callAction(target, "limit show", { account })).limits.flatMap(({ key, name, spent }) => (key === "class" && name !== null ? [[name, spent]] : [])));
  return { ...changes, target, stop, renewals, byOwner, byAssistant, listed, spent };
};

const real = Clock.Clock.defaultValue();

const hurried: Clock.Clock = {
  currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe(),
  currentTimeMillis: real.currentTimeMillis,
  currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
  currentTimeNanos: real.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: real.monotonicTimeNanos,
  sleep: () => real.sleep(Duration.millis(20)),
};

const message = (text: string) => ({ conversation: "c-1", text });

const resultOf = (answer: unknown) => (typeof answer === "object" && answer !== null && "result" in answer ? answer.result : answer);

describe("a write whose recipe is replaced by one that renames its limit class", () => {
  test.each(["byOwner", "byAssistant"] as const)("while it waits for its Chrome is sent once with a normal answer, and the next write counts in the new class, %s", async (caller) => {
    const world = await worldOf(`renamed-${caller}`);
    const site = fixtureSite();
    const held = gate();
    let first = true;
    const engine = await engineOn(world, site.executor, fixtureRecipe, () =>
      Effect.suspend(() => {
        const waits = first;
        first = false;
        return waits ? held.wait : Effect.void;
      }),
    );
    const sending = engine[caller]("send_message", message("first"), "i-1");
    await held.reached;
    await engine.replace(renamed("class", "message", "letters"));
    held.open();
    const answer = resultOf(await sending);
    const sent = site.mutations();
    const before = await engine.spent();
    await engine[caller]("send_message", message("second"), "i-2");
    const after = await engine.spent();
    expect({ answer, sent, before: before["letters"], after: after["letters"], former: "message" in after, mutations: site.mutations() }).toEqual({ answer: { id: "c-1-m2" }, sent: 1, before: 0, after: 2, former: false, mutations: 2 });
  });

  test.each([
    ["its class", renamed("class", "message", "letters")],
    ["its route", renamed("route", "send", "post")],
    ["the class of its reads alone", renamed("class", "read", "looks")],
  ])("and that was admitted before the engine died is sent once by a repeat with the same intent id when the new recipe renames %s", async (part, next) => {
    const world = await worldOf(`restart-${part.replaceAll(" ", "-")}`);
    const site = fixtureSite();
    const dying = await engineOn(world, site.executor, fixtureRecipe, () => Effect.die(new Error("The process is gone.")));
    const cut = await dying.byOwner("send_message", message("hello"), "i-1");
    await dying.stop();
    const before = site.mutations();
    const engine = await engineOn(world, site.executor, next);
    const repeats = [resultOf(await engine.byOwner("send_message", message("hello"), "i-1")), resultOf(await engine.byOwner("send_message", message("hello"), "i-1"))];
    expect({ failed: resultOf(cut) !== undefined, before, repeats, mutations: site.mutations() }).toEqual({ failed: true, before: 0, repeats: [{ id: "c-1-m2" }, expect.objectContaining({ outcome: "committed" })], mutations: 1 });
  });
});

test("a stop of a bridge ends the connections of its accounts alone", async () => {
  const world = await worldOf("bridge-stop");
  const [first, second] = [freshSelector(), freshSelector()];
  await inRegistry(world.root, (registry) => Effect.andThen(registry.enrol(first, "line", "several"), registry.enrol(second, "whatsapp", "several")));
  const engine = await engineOn(world, fixtureSite().executor);
  await engine.stopBridge("line");
  expect(engine.renewals).toEqual([[first]]);
});

test("a stop of a bridge ends the connections of its accounts once, although the list of accounts cannot be read at first", async () => {
  const world = await worldOf("bridge-stop-unread");
  const first = freshSelector();
  await inRegistry(world.root, (registry) => registry.enrol(first, "line", "several"));
  const engine = await engineOn(world, fixtureSite().executor);
  const accounts = new Database(registryFile(world.root));
  accounts.run("ALTER TABLE account RENAME TO away");
  const paused = await answerOf(actionOver(engine.target, "account pause", { account: first }));
  await engine.stopBridge("line");
  const unread = [...engine.renewals];
  accounts.run("ALTER TABLE away RENAME TO account");
  accounts.close();
  await until(async () => engine.renewals.length > 0);
  await Bun.sleep(1_500);
  expect({ paused, unread, later: engine.renewals }).toEqual({ paused: "StoreRefused", unread: [], later: [[first]] });
}, 30_000);

describe("a recipe that is withdrawn", () => {
  const repaired = described("Reads one conversation, repaired.");

  test("ends the connections of its accounts once, although the list of accounts cannot be read at first", async () => {
    const world = await worldOf("unread");
    const engine = await engineOn(world, fixtureSite().executor, fixtureRecipe, undefined, hurried);
    const accounts = new Database(registryFile(world.root));
    accounts.run("ALTER TABLE account RENAME TO away");
    const paused = await answerOf(actionOver(engine.target, "account pause", { account: world.account }));
    await engine.withdraw(fixtureRecipe);
    const unread = engine.renewals.flat();
    accounts.run("ALTER TABLE away RENAME TO account");
    accounts.close();
    await until(async () => engine.renewals.flat().length > 0);
    await Bun.sleep(300);
    expect({ paused, unread, later: engine.renewals.flat() }).toEqual({ paused: "StoreRefused", unread: [], later: [world.account] });
  }, 30_000);

  test.each([
    ["alone", undefined],
    ["together with a repaired one that has the same tools", repaired],
  ])("%s while the answer to its write is out leaves the result, the attempt and the count of messages", async (label, next) => {
    const world = await worldOf(`answer-out-${label.slice(0, 5)}`);
    const site = fixtureSite();
    const held = gate();
    const engine = await engineOn(world, { ...site.executor, write: (request) => Effect.tap(site.executor.write(request), () => held.wait) });
    const sending = engine.byAssistant("send_message", message("hello"), "i-1");
    await held.reached;
    await engine.withdraw(fixtureRecipe);
    if (next !== undefined) await engine.replace(next);
    held.open();
    const answer = await sending;
    const shown = await engine.byAssistant("ownmcp_attempt_show", { tool: "send_message", intentId: "i-1" });
    await until(async () => (await engine.listed()).includes("send_message") === (next !== undefined));
    const repeat = await engine.byAssistant("send_message", message("hello"), "i-1");
    expect({ answer, shown, repeat, mutations: site.mutations() }).toEqual({
      answer: { id: "c-1-m2" },
      shown: expect.objectContaining({ state: "committed" }),
      repeat: next === undefined ? unknownTool : expect.objectContaining({ outcome: "committed" }),
      mutations: 1,
    });
  });

  test("while the answer to its write gets lost leaves OutcomeUnknown and the attempt, and a repeat sends nothing, also under the next recipe", async () => {
    const world = await worldOf("answer-lost");
    const site = fixtureSite();
    const held = gate();
    let arrived = 0;
    const engine = await engineOn(world, {
      ...site.executor,
      write: (request) =>
        Effect.andThen(
          Effect.sync(() => (arrived += 1)),
          Effect.andThen(held.wait, Effect.fail(new ReplyLost({ operation: request.operation }))),
        ),
    });
    const sending = engine.byAssistant("send_message", message("hello"), "i-1");
    await held.reached;
    await engine.withdraw(fixtureRecipe);
    held.open();
    const answer = await sending;
    const shown = async () => engine.byAssistant("ownmcp_attempt_show", { tool: "send_message", intentId: "i-1" });
    await until(async () => !(await engine.listed()).includes("send_message"));
    const seen = [await shown(), await engine.byAssistant("send_message", message("hello"), "i-1"), await shown()];
    await engine.replace(repaired);
    await until(async () => (await engine.listed()).includes("send_message"));
    const later = await engine.byAssistant("send_message", message("hello"), "i-1");
    const unclear = expect.objectContaining({ state: "maybe_committed" });
    expect({ answer, seen, later, last: await shown(), arrived }).toEqual({ answer: "OutcomeUnknown", seen: [unclear, unknownTool, unclear], later: "OutcomeUnknown", last: unclear, arrived: 1 });
  });

  test("ends a read whose request is out with RecipeRemoved, also when a repaired one has the same tool", async () => {
    const world = await worldOf("read-out");
    const site = fixtureSite();
    const held = gate();
    let first = true;
    const engine = await engineOn(world, {
      ...site.executor,
      read: (request) =>
        Effect.tap(site.executor.read(request), () => {
          const waits = first;
          first = false;
          return waits ? held.wait : Effect.void;
        }),
    });
    const reading = engine.byAssistant("whoami");
    await held.reached;
    await engine.withdraw(fixtureRecipe);
    await engine.replace(repaired);
    held.open();
    expect([await reading, await engine.byAssistant("whoami")]).toEqual(["RecipeRemoved", { id: world.account }]);
  });

  test("leaves the tools of every client, keeps the name of its accounts and answers a new call with RecipeRemoved, and the next recipe or the same one brings all back", async () => {
    const world = await worldOf("off");
    const site = fixtureSite();
    const engine = await engineOn(world, site.executor);
    const labels = async () => JSON.stringify(await callAction(engine.target, "account list", {}));
    const before = await labels();
    await engine.withdraw(fixtureRecipe);
    await until(async () => !(await engine.listed()).includes("whoami"));
    const off = { listed: (await engine.listed()).includes("whoami"), owner: await engine.byOwner("whoami"), assistant: await engine.byAssistant("whoami"), labels: (await labels()).replace('"integrationInstalled":false', '"integrationInstalled":true') === before };
    const requests = site.requests().length;
    await engine.replace(repaired);
    await until(async () => (await engine.listed()).includes("whoami"));
    const back = await engine.byAssistant("whoami");
    await engine.withdraw(repaired);
    await until(async () => !(await engine.listed()).includes("whoami"));
    await engine.replace(fixtureRecipe);
    await until(async () => (await engine.listed()).includes("whoami"));
    expect({ off, requests, back, first: await engine.byAssistant("whoami") }).toEqual({ off: { listed: false, owner: "RecipeRemoved", assistant: unknownTool, labels: true }, requests: 0, back: { id: world.account }, first: { id: world.account } });
  });
});

test("a new recipe with another description and one more tool reaches two open clients with one list notice each, and a read that runs ends on its own recipe", async () => {
  const world = await worldOf("notices");
  const site = fixtureSite();
  const held = gate();
  let first = true;
  const engine = await engineOn(world, {
    ...site.executor,
    read: (request) =>
      Effect.andThen(
        Effect.suspend(() => {
          const waits = first;
          first = false;
          return waits ? held.wait : Effect.void;
        }),
        site.executor.read(request),
      ),
  });
  const clients = [await mcpAt(engine.target, "default"), await mcpAt(engine.target, "default")];
  for (const client of clients) client.listen();
  await Bun.sleep(300);
  const quiet = clients.map((client) => client.changes());
  const reading = engine.byAssistant("whoami");
  await held.reached;
  await engine.replace(siteRecipeWith({ "tools.get_conversation.description": "Another description.", "tools.who_else": { ...fixtureRecipe.document.tools["whoami"], description: "Reads the account." } }));
  await until(async () => (await engine.listed()).includes("who_else"));
  await Bun.sleep(300);
  const seen = await Promise.all(
    clients.map(async (client, at) => {
      const tools = await client.tools();
      return { notices: client.changes() - (quiet[at] ?? 0), added: tools.some(({ name }) => name === "who_else"), description: JSON.stringify(tools.find(({ name }) => name === "get_conversation")).includes("Another description.") };
    }),
  );
  held.open();
  const read = await reading;
  for (const client of clients) client.close();
  expect({ seen, read }).toEqual({ seen: [1, 2].map(() => ({ notices: 1, added: true, description: true })), read: { id: world.account } });
});

test("a new recipe renews the Chrome of its account when it changes the sign-in request, a marker or an error, and leaves it for every other change", async () => {
  const world = await worldOf("renewals");
  const engine = await engineOn(world, fixtureSite().executor);
  const next = {
    description: described("Another description."),
    limits: renamed("class", "message", "letters"),
    request: siteRecipeWith({ "operations.session.path": "/session/urn" }),
    checkpoint: siteRecipeWith({ "auth.checkpoint": [{ location: "/checkpoint" }] }),
    signedOut: siteRecipeWith({ "auth.signedOut": [{ location: "/login" }] }),
    errors: siteRecipeWith({ "auth.errors": [{ status: 403, error: "RequestDenied" }] }),
  };
  const seen: Record<string, unknown> = {};
  for (const [name, recipe] of Object.entries(next)) {
    await engine.replace(fixtureRecipe);
    engine.renewals.splice(0);
    await engine.replace(recipe);
    seen[name] = engine.renewals.flat();
  }
  expect(seen).toEqual({ description: [], limits: [], request: [world.account], checkpoint: [world.account], signedOut: [world.account], errors: [world.account] });
});

test("a new recipe that is withdrawn before it takes its place never answers, the installed one stays, and a later change brings it", async () => {
  const world = await worldOf("withdrawn-first");
  const engine = await engineOn(world, fixtureSite().executor);
  const next = withTool("who_else");
  await engine.replace(next, Effect.promise(() => engine.withdraw(next)));
  const early = [resultOf(await engine.byOwner("who_else")), resultOf(await engine.byOwner("whoami"))];
  await engine.replace(next);
  expect({ early, later: resultOf(await engine.byOwner("who_else")) }).toEqual({ early: [expect.not.objectContaining({ id: world.account }), { id: world.account }], later: { id: world.account } });
});

test("a new recipe with another sign-in leaves the installed one while the accounts cannot be read, and renews the Chrome of the account when they can", async () => {
  const world = await worldOf("unread");
  const next = siteRecipeWith({ "operations.session.path": "/session/urn", "tools.who_else": { ...fixtureRecipe.document.tools["whoami"], description: "Reads the account." } });
  const file = registryFile(world.root);
  const accounts = fs.readFileSync(file);
  fs.writeFileSync(file, "no registry, ".repeat(400));
  const engine = await engineOn(world, fixtureSite().executor);
  const change = await engine.replace(next).then(
    () => "replaced",
    () => "refused",
  );
  fs.writeFileSync(file, accounts);
  const answers = async (tool: string) => JSON.stringify(await engine.byOwner(tool)).includes(world.account);
  const during = { whoami: await until(() => answers("whoami")), who_else: await answers("who_else"), renewals: engine.renewals.flat() };
  await engine.replace(next);
  expect({ change, during, who_else: await answers("who_else"), renewals: engine.renewals.flat() }).toEqual({ change: "refused", during: { whoami: true, who_else: false, renewals: [] }, who_else: true, renewals: [world.account] });
});

describe("the new tools of an assistant that has them off", () => {
  const newTool = "who_else";

  test.each([
    ["an older recipe without the tool took its place", fixtureRecipe, false],
    ["its recipe is withdrawn and its account is disconnected", undefined, true],
  ])("stay off when the assistant gets new tools again while %s, and the recipe returns", async (_, meanwhile, leaves) => {
    const world = await worldOf(leaves ? "new-tools-left" : "new-tools-older");
    const site = fixtureSite();
    const engine = await engineOn(world, site.executor);
    await engine.byAssistant("send_message", message("hello"), "i-1");
    await savedNewTools(engine.target, "off");
    const bad = withTool(newTool);
    await engine.replace(bad);
    const closed = (await engine.listed()).includes(newTool);
    await engine.withdraw(bad);
    if (leaves) await callAction(engine.target, "account disconnect", { account: world.account });
    if (meanwhile !== undefined) await engine.replace(meanwhile);
    const saved = await savedNewTools(engine.target, "level");
    const attempt = await engine.byAssistant("ownmcp_attempt_show", { tool: "send_message", intentId: "i-1" });
    await engine.replace(withTool(newTool, "Reads the account again."));
    const called = await engine.byOwner(newTool);
    expect({ closed, saved, attempt, opened: (await engine.listed()).includes(newTool), byAssistant: await engine.byAssistant(newTool), owner: leaves ? called : resultOf(called) }).toEqual({
      closed: false,
      saved: "level",
      attempt: expect.objectContaining({ state: "committed" }),
      opened: false,
      byAssistant: expect.anything(),
      owner: leaves ? expect.anything() : { id: world.account },
    });
  });
});
