import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { standardLimits } from "@ownmcp.dev/format/limits";
import { RecipeVersion } from "@ownmcp.dev/format/registry";
import { Effect, Schema } from "effect";
import { chromeBrowser, type ConnectEngine, connectedAs, connectEngineAt, type ConnectOptions, scriptedBrowser } from "../test/connect-engine.ts";
import { siteTextWith } from "../test/edited-recipe.ts";
import { scratch } from "../test/harness.ts";
import { chat, chatWith } from "../test/bridge/chat.ts";
import { actionOver, callAction, fixtureLogo, fixtureRecipe, integration, json, openRecipe, type Special } from "../test/platform-engine.ts";
import { probedBrowser } from "../test/probed-browser.ts";
import { answerOf, assistantAt, closeAll, grantedIn, until } from "../test/registered-accounts.ts";
import { absentShell, entryOf, standInRegistry, withdrawal } from "../test/stand-in-registry.ts";
import { noConnections } from "./bridge/host.ts";
import { bridgeProvider } from "./bridge/provider.ts";
import { bridgeStops } from "./bridge/stops.ts";
import { InstalledBridges, type Provider } from "./offered.ts";
import { type PrivateVersion, privateFileIn } from "./private-recipe-file.ts";
import { makePrivateRecipes, type PrivateRecipes } from "./private-recipes.ts";
import type { RecipeChanges, RecipeFollower } from "./recipe-changes.ts";
import { followRegistry } from "./registry.ts";

const engines: Array<ConnectEngine> = [];

afterEach(async () => {
  await closeAll();
  for (const engine of engines.splice(0).reverse()) await engine.stop();
});

const version = Schema.decodeUnknownSync(RecipeVersion);

const limitsIn = Schema.decodeUnknownSync(Schema.Struct({ limits: Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.NullOr(Schema.String), spent: Schema.Number })) }));

const withTool = (...names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [`tools.${name}`, { ...fixtureRecipe.document.tools["whoami"], description: `Reads the account, ${name}.` }]));

const ownWith = (names: ReadonlyArray<string>, base = "1.0.0"): PrivateVersion => ({ recipe: siteTextWith({ id: integration, ...withTool(...names) }), logo: fixtureLogo, sameId: [], base: { version: version(base), digest: "0" } });

const deviceOf = (label: string, installed: ReadonlyMap<string, Provider> = new Map(), special?: Special) => {
  const root = scratch(`private-${label}`);
  const browser = scriptedBrowser(root, special);
  const registry = standInRegistry(path.join(scratch(`private-files-${label}`), "1"));
  const start = async ({ lease = browser, ...options }: ConnectOptions & { readonly lease?: Parameters<typeof connectEngineAt>[1] } = {}, changed: (changes: RecipeChanges["Service"]) => RecipeChanges["Service"] = (changes) => changes) => {
    const made = Promise.withResolvers<PrivateRecipes>();
    const follow: RecipeFollower = (changes) => Effect.andThen(Effect.map(Effect.provideService(makePrivateRecipes(changed(changes)), InstalledBridges, installed), made.resolve), followRegistry(changes));
    const engine = await connectEngineAt(root, lease, { shell: registry.shell, follow, ...options });
    engines.push(engine);
    const own = await made.promise;
    const refresh = () => callAction(engine.target, "integration refresh", {});
    const call = async (account: string, tool: string, input: Schema.JsonObject = {}) => {
      const answer: unknown = await answerOf(actionOver(engine.target, "tool call", { tool, account, input }));
      return Reflect.get(Object(answer), "result") ?? answer;
    };
    const release = (released: PrivateVersion, site = integration) => Effect.runPromise(own.release(site, released));
    const withdraw = () => Effect.runPromise(own.withdraw(integration));
    const turn = (tool: string, isOn: boolean) => Effect.runPromise(own.turn(integration, tool, isOn));
    const use = (wanted: "private" | "public") => Effect.runPromise(own.use(integration, wanted));
    const states = async (): Promise<ReadonlyArray<unknown>> => {
      const { file, recipes } = await Effect.runPromise(own.states);
      return [file, ...recipes.map(({ runs, base, newer }) => [runs, base, newer])];
    };
    const shown = () => Effect.runPromise(own.states);
    return { ...engine, refresh, call, release, withdraw, turn, use, states, shown };
  };
  return { root, browser, registry, start };
};

const connectedDevice = async (label: string) => {
  const device = deviceOf(label);
  device.registry.publish([entryOf("1.0.0")]);
  const engine = await device.start();
  return { ...device, engine, account: await connectedAs(engine, device.browser, "ann") };
};

const ann = { id: "ann" };

const failureOf = (work: Promise<unknown>) => work.then(() => "done", (error: unknown): unknown => Reflect.get(Object(error), "_tag"));

const newLimits = { limits: { ...standardLimits, routes: { api: { perMinute: 20 }, send: { perMinute: 20 } } }, "operations.sendMessage.class": "change", "operations.transportWrite.class": "change", "operations.findConversation.class": "change" };

const aloneWith = (edits: object, id = integration): PrivateVersion => ({ recipe: siteTextWith({ id, ...newLimits, ...edits }), logo: fixtureLogo, sameId: [] });

const posting = (...names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [`tools.${name}`, { description: "Posts a search.", task: { kind: "single", operation: "findConversation" } }]));

const basedOn = (edits: object): PrivateVersion => ({ ...ownWith([]), recipe: siteTextWith({ id: integration, ...edits }) });

const refusalOf = (work: Promise<unknown>) => work.then(() => "done", (error: unknown): unknown => Reflect.get(Object(error), "paths"));

const answersOf = async (engine: { readonly call: (account: string, tool: string) => Promise<unknown> }, account: string, tools: ReadonlyArray<string>) => {
  const answers: Record<string, boolean> = {};
  for (const tool of tools) answers[tool] = Bun.deepEquals(await engine.call(account, tool), ann);
  return answers;
};

describe("a private recipe", () => {
  test("gives its tool to a client that stays connected, and keeps it after a look at the registry and a new start, also one without a registry", async () => {
    const { registry, start, engine, account } = await connectedDevice("release");
    const assistant = await assistantAt(engine.target);
    await engine.release(ownWith(["own_tool"]));
    await until(async () => (await assistant.listed()).includes("own_tool"));
    registry.publish([entryOf("1.1.0", withTool("public_tool"))]);
    await engine.refresh();
    const tools = ["whoami", "own_tool", "public_tool"];
    const looked: ReadonlyArray<unknown> = [await answersOf(engine, account, tools), await engine.states()];
    await engine.stop();
    const next = await start();
    await next.refresh();
    const answers = { whoami: true, own_tool: true, public_tool: false };
    const kept: ReadonlyArray<unknown> = [answers, ["whole", ["current", "1.0.0", "1.1.0"]]];
    const restarted: ReadonlyArray<unknown> = [await answersOf(next, account, tools), await next.states()];
    await next.stop();
    const alone = await answersOf(await start({ shell: absentShell }), account, tools);
    expect({ looked, restarted, alone }).toEqual({ looked: kept, restarted: kept, alone: answers });
  });

  test("goes back one step at a time: to the private one before, then to the newest public one", async () => {
    const { registry, engine, account } = await connectedDevice("back");
    await engine.release(ownWith(["first"]));
    await engine.release(ownWith(["second"]));
    await engine.release(ownWith(["second"]));
    registry.publish([entryOf("1.1.0", withTool("public_tool"))]);
    await engine.refresh();
    const seen: Array<unknown> = [];
    const tools = ["first", "second", "public_tool"];
    for (const _ of ["to the first", "to the public one"]) {
      await engine.withdraw();
      await engine.refresh();
      seen.push(await answersOf(engine, account, tools));
    }
    const over = await failureOf(engine.withdraw());
    expect({ seen, states: await engine.states(), over }).toEqual({
      seen: [
        { first: true, second: false, public_tool: false },
        { first: false, second: false, public_tool: true },
      ],
      states: ["whole"],
      over: "InputInvalid",
    });
  });

  test("that no longer loads gives way to the one before, then to the public one", async () => {
    const { root, start, engine, account } = await connectedDevice("fallback");
    await engine.release(ownWith(["first"]));
    await engine.release(ownWith(["second"]));
    await engine.stop();
    const breaks = (part: "current" | "before") => {
      const file = JSON.parse(readFileSync(privateFileIn(root), "utf8"));
      file.recipes[0][part].recipe = "{}";
      writeFileSync(privateFileIn(root), JSON.stringify(file));
    };
    const seen: Array<unknown> = [];
    for (const part of ["current", "before"] as const) {
      breaks(part);
      const next = await start();
      await next.refresh();
      seen.push([await answersOf(next, account, ["whoami", "first", "second"]), await next.states()]);
      await next.stop();
    }
    expect(seen).toEqual([
      [{ whoami: true, first: true, second: false }, ["whole", ["before", "1.0.0", undefined]]],
      [{ whoami: true, first: false, second: false }, ["whole", ["public", undefined, undefined]]],
    ]);
  });

  test("goes off when the version it started from is withdrawn, stays off after a start without a registry, and comes back with the version", async () => {
    const { registry, start, engine, account } = await connectedDevice("withdrawn");
    await engine.release(ownWith(["own_tool"]));
    registry.publish([entryOf("1.1.0")], [withdrawal("1.0.0")]);
    await engine.refresh();
    const off = [await engine.call(account, "own_tool"), await engine.states()];
    await engine.stop();
    const alone = await start({ shell: absentShell });
    const restarted = [await alone.call(account, "own_tool"), await alone.states()];
    await alone.stop();
    const next = await start();
    registry.publish([entryOf("1.1.0")]);
    await next.refresh();
    const gone = "RecipeRemoved";
    expect({ off, restarted, back: await next.call(account, "own_tool") }).toEqual({ off: [gone, ["whole", ["off", "1.0.0", "1.1.0"]]], restarted: [gone, ["whole", ["off", "1.0.0", "1.1.0"]]], back: ann });
  });

  test("leaves a public one behind that still goes off when its version is withdrawn, also in an engine that started with the private one", async () => {
    const { registry, start, engine, account } = await connectedDevice("public-off");
    await engine.release(ownWith(["own_tool"]));
    await engine.stop();
    const next = await start();
    await next.refresh();
    await next.withdraw();
    const back = await next.call(account, "whoami");
    registry.publish([], [withdrawal("1.0.0")]);
    await next.refresh();
    expect({ back, off: await next.call(account, "whoami") }).toEqual({ back: ann, off: "RecipeRemoved" });
  });

  test("keeps a tool off that the person turned off, in a new release, after a new start and until it is turned on, while the public one has it", async () => {
    const { registry, start, engine, account } = await connectedDevice("turned-off");
    registry.publish([entryOf("1.1.0", withTool("shared_tool"))]);
    await engine.refresh();
    const assistant = await assistantAt(engine.target);
    await engine.release(ownWith(["own_tool", "shared_tool"]));
    await until(async () => (await assistant.listed()).includes("own_tool"));
    for (const tool of ["own_tool", "shared_tool"]) await engine.turn(tool, false);
    const listed = async () => (await assistant.listed()).filter((name) => ["whoami", "own_tool", "shared_tool"].includes(name));
    await until(async () => (await listed()).length === 1);
    const tools = ["whoami", "own_tool", "shared_tool"];
    const off = await answersOf(engine, account, tools);
    await engine.release(ownWith(["own_tool", "shared_tool", "third_tool"]));
    const released = await answersOf(engine, account, [...tools, "third_tool"]);
    await engine.stop();
    const next = await start();
    await next.refresh();
    const restarted = await answersOf(next, account, tools);
    await next.turn("own_tool", true);
    const on = await answersOf(next, account, tools);
    const unknown = await failureOf(next.turn("no_tool", false));
    for (const _ of ["to the first", "to the public one"]) await next.withdraw();
    const quiet = { whoami: true, own_tool: false, shared_tool: false };
    expect({ off, released, restarted, on, back: await answersOf(next, account, tools), unknown }).toEqual({
      off: quiet,
      released: { ...quiet, third_tool: true },
      restarted: quiet,
      on: { ...quiet, own_tool: true },
      back: { whoami: true, own_tool: false, shared_tool: true },
      unknown: "InputInvalid",
    });
  });

  test("rests while the person uses the public one, also through a new release and a new start, and comes back whole", async () => {
    const { registry, start, engine, account } = await connectedDevice("rests");
    registry.publish([entryOf("1.1.0", withTool("public_tool"))]);
    await engine.release(ownWith(["first"]));
    await engine.turn("first", false);
    await engine.release(ownWith(["first", "second"]));
    await engine.use("public");
    await engine.refresh();
    const tools = ["first", "second", "third", "public_tool"];
    const rests = await answersOf(engine, account, tools);
    const said = await engine.release(ownWith(["first", "second", "third"]));
    const released = await answersOf(engine, account, tools);
    await engine.stop();
    const next = await start();
    await next.refresh();
    const restarted = await answersOf(next, account, tools);
    await next.use("private");
    await next.refresh();
    const back = await answersOf(next, account, tools);
    await next.withdraw();
    const isPublic = { first: false, second: false, third: false, public_tool: true };
    expect({ rests, said, released, restarted, back, before: await answersOf(next, account, tools) }).toEqual({
      rests: isPublic,
      said: { rests: true, off: ["first"] },
      released: isPublic,
      restarted: isPublic,
      back: { first: false, second: true, third: true, public_tool: false },
      before: { first: false, second: true, third: false, public_tool: false },
    });
  });

  test("stays at rest, with the reason, when the public one got stricter limits meanwhile", async () => {
    const { registry, engine, account } = await connectedDevice("stricter");
    await engine.release(ownWith(["first"]));
    await engine.use("public");
    registry.publish([entryOf("1.1.0", { ...withTool("public_tool"), "limits.accountPerDay": 100 })]);
    await engine.refresh();
    const refused = await engine.use("private").catch((error: unknown) => [Reflect.get(Object(error), "paths"), JSON.stringify(error).includes("more than the public version")]);
    const { recipes } = await engine.shown();
    expect({ refused, rests: recipes.map(({ rests }) => rests), answers: await answersOf(engine, account, ["first", "public_tool"]) }).toEqual({ refused: [["/version"], true], rests: [true], answers: { first: false, public_tool: true } });
  });

  test("goes one step back while it rests, and the public one answers all the time", async () => {
    const { registry, engine, account } = await connectedDevice("rests-back");
    registry.publish([entryOf("1.1.0", withTool("public_tool"))]);
    const said = [await engine.release(ownWith(["first"])), await engine.release(ownWith(["second"]))];
    await engine.use("public");
    await engine.refresh();
    const tools = ["first", "second", "public_tool"];
    await engine.withdraw();
    const back = [await answersOf(engine, account, tools)];
    await engine.use("private");
    back.push(await answersOf(engine, account, tools));
    await engine.use("public");
    await engine.withdraw();
    back.push(await answersOf(engine, account, tools));
    const isPublic = { first: false, second: false, public_tool: true };
    expect({ said, back, left: await engine.states() }).toEqual({
      said: [{ rests: false, off: [] }, { rests: false, off: [] }],
      back: [isPublic, { first: true, second: false, public_tool: false }, isPublic],
      left: ["whole"],
    });
  });

  test.each(["a release", "the public one"])("keeps a tool off that the person turned off while %s waits for its turn", async (waiting) => {
    const { root, start, engine, account } = await connectedDevice("waiting");
    await engine.release(ownWith(["first", "second"]));
    await engine.turn("first", false);
    await engine.stop();
    const next = await start({}, (changes) => ({ ...changes, replace: (_, decide) => Effect.andThen(decide, Effect.never) }));
    void (waiting === "a release" ? next.release(ownWith(["first", "third"])) : next.use("public")).catch(() => {});
    await until(async () => /third|"rests":/u.test(readFileSync(privateFileIn(root), "utf8")));
    expect(await answersOf(next, account, ["first", "second"])).toEqual({ first: false, second: true });
  });

  test("gives a tool that may change something to no assistant that only reads, also when it calls itself reading, and to one that writes without an intent id", async () => {
    const { root, start, engine, account } = await connectedDevice("rights");
    await engine.stop();
    const seen: Array<unknown> = [];
    for (const level of ["read", "readWrite"] as const) {
      grantedIn(root, { [account]: level });
      const next = await start();
      const assistant = await assistantAt(next.target);
      const asked = async () => [await assistant.outcome("whoami", { account }), await assistant.outcome("read_conversation", { account, with: "bo" })];
      const hint = async () => (await assistant.tools()).flatMap(({ name, annotations, inputSchema }) => (name === "read_conversation" ? [Reflect.get(Object(annotations), "readOnlyHint"), Object.keys(Object(Reflect.get(Object(inputSchema), "properties"))).includes("intentId")] : []));
      const seenPublic = [...(await asked()), ...(await hint())];
      await next.release(ownWith([]));
      seen.push({ level, public: seenPublic, private: [...(await asked()), ...(await hint())] });
      await next.withdraw();
      await next.stop();
    }
    const reached = "UpstreamChanged";
    expect(seen).toEqual([
      { level: "read", public: [ann, reached, true, false], private: [ann, "GrantDenied", false, false] },
      { level: "readWrite", public: [ann, reached, true, false], private: [ann, reached, false, false] },
    ]);
  });

  test("is refused with a limit above the public version, and the one before runs on", async () => {
    const { engine, account } = await connectedDevice("limits");
    await engine.release(ownWith(["first"]));
    const raised = { ...ownWith(["second"]), recipe: siteTextWith({ id: integration, ...withTool("second"), "limits.accountPerDay": 2_001 }) };
    const lowered = { ...ownWith(["third"]), recipe: siteTextWith({ id: integration, ...withTool("third"), "limits.accountPerDay": 10 }) };
    const tools = ["first", "second", "third"];
    const refused = await engine.release(raised).catch((error: unknown) => Reflect.get(Object(error), "paths"));
    const before = await answersOf(engine, account, tools);
    await engine.release(lowered);
    expect({ refused, before, after: await answersOf(engine, account, tools) }).toEqual({
      refused: ["/recipe/limits/accountPerDay"],
      before: { first: true, second: false, third: false },
      after: { first: false, second: false, third: true },
    });
  });

  test("shows the app its tools with what they do, which are off and which the public one has, and the time of the release, also while it rests", async () => {
    const { engine } = await connectedDevice("shown");
    await engine.release(ownWith(["first"]));
    await engine.release(ownWith(["first", "second"]));
    await engine.turn("second", false);
    const look = async () => {
      const { recipes } = await engine.shown();
      const [held] = recipes;
      return { ...held, tools: held?.tools.filter(({ name }) => ["second", "read_conversation", "send_message"].includes(name)) };
    };
    const runs = await look();
    await engine.release(ownWith(["first", "second"]));
    const again = await look();
    await engine.use("public");
    const rests = await look();
    const tool = { isOff: false, isPublic: true, changes: true };
    expect({ runs, again: again.releasedAt === runs.releasedAt, rests: { ...rests, isSame: rests.releasedAt === runs.releasedAt && Bun.deepEquals(rests.tools, runs.tools) } }).toEqual({
      runs: {
        integration, name: fixtureRecipe.document.name, runs: "current", base: version("1.0.0"), releasedAt: expect.any(Number),
        tools: [{ ...tool, name: "read_conversation", description: "Finds a conversation by participant and reads it." }, { ...tool, name: "send_message", description: "Sends a message to a conversation." }, { name: "second", description: "Reads the account, second.", changes: false, isOff: true, isPublic: false }],
      },
      again: true,
      rests: { integration, name: fixtureRecipe.document.name, runs: "public", rests: true, releasedAt: expect.any(Number), tools: expect.any(Array), isSame: true },
    });
  });

  test("gives way at the start when its stored limits are above the public ones, or when the public ones cannot be read", async () => {
    const { root, start, engine, account } = await connectedDevice("stored");
    await engine.release(ownWith(["first"]));
    await engine.stop();
    const raised = siteTextWith({ id: integration, ...withTool("first"), "operations.sendMessage.class": "read" });
    const edited = (file: string, change: (held: Record<string, unknown>) => void) => {
      const held = JSON.parse(readFileSync(file, "utf8"));
      change(held);
      writeFileSync(file, JSON.stringify(held));
    };
    const own = readFileSync(privateFileIn(root), "utf8");
    edited(privateFileIn(root), (held) => void Object.assign(Reflect.get(Object(held["recipes"]), 0).current, { recipe: raised }));
    const above = await start();
    const answers = [await answersOf(above, account, ["whoami", "first"])];
    await above.stop();
    writeFileSync(privateFileIn(root), own);
    edited(path.join(root, "recipes.json"), (held) => void Object.assign(Reflect.get(Object(held["sites"]), 0).held.entry, { recipe: "{}" }));
    const unread = await start();
    answers.push(await answersOf(unread, account, ["whoami", "first"]));
    const refused = await unread.release(ownWith(["second"])).catch((error: unknown) => Reflect.get(Object(error), "paths"));
    expect({ answers, refused }).toEqual({ answers: [{ whoami: true, first: false }, { whoami: false, first: false }], refused: ["/integration"] });
  });

  test("is the old one as a whole or the new one as a whole when the engine ends between the file and the change of the running engine", async () => {
    const { root, start, engine, account } = await connectedDevice("killed");
    await engine.release(ownWith(["first"]));
    await engine.stop();
    const ending = await start({}, (changes) => ({ ...changes, replace: (_, decide) => Effect.andThen(decide, Effect.never) }));
    void ending.release(ownWith(["second"])).catch(() => {});
    await until(async () => (await ending.states()).length > 1 && readFileSync(privateFileIn(root), "utf8").includes("second"));
    const tools = ["first", "second"];
    const before = await answersOf(ending, account, tools);
    await ending.stop();
    expect({ before, after: await answersOf(await start(), account, tools) }).toEqual({ before: { first: true, second: false }, after: { first: false, second: true } });
  });
});

describe("the file of the private recipes", () => {
  test("that is damaged stays as a copy, the public recipe answers, and a release starts a new file", async () => {
    const { root, start, engine, account } = await connectedDevice("damaged");
    await engine.stop();
    writeFileSync(privateFileIn(root), "{ damaged");
    const next = await start();
    await next.refresh();
    const before = [await next.states(), await next.call(account, "whoami")];
    await next.release(ownWith(["own_tool"]));
    const copies = readdirSync(root).filter((name) => name.startsWith("private-recipes.json.unread-"));
    expect({ before, copies: copies.map((name) => readFileSync(path.join(root, name), "utf8")), after: [await next.states(), await next.call(account, "own_tool")] }).toEqual({
      before: [["damaged"], ann],
      copies: ["{ damaged"],
      after: [["whole", ["current", "1.0.0", undefined]], ann],
    });
  });

  test("that cannot be read or written refuses a release, and the tools stay as they are", async () => {
    const { root, start, engine, account } = await connectedDevice("unreadable");
    await engine.stop();
    mkdirSync(privateFileIn(root));
    const next = await start();
    const refused = await failureOf(next.release(ownWith(["own_tool"])));
    expect({ refused, states: await next.states(), answers: await answersOf(next, account, ["whoami", "own_tool"]) }).toEqual({ refused: "NotSaved", states: ["unreadable"], answers: { whoami: true, own_tool: false } });
  });

  test("that cannot be read at the start stays as it is once it can be read again, until the next start", async () => {
    const { root, start, engine, account } = await connectedDevice("locked");
    await engine.release(ownWith(["own_tool"]));
    await engine.stop();
    const file = privateFileIn(root);
    const held = readFileSync(file, "utf8");
    rmSync(file);
    mkdirSync(file);
    const next = await start();
    rmdirSync(file);
    writeFileSync(file, held);
    const refused = await failureOf(next.release(ownWith(["other_tool"])));
    const kept = readFileSync(file, "utf8") === held;
    await next.stop();
    expect({ refused, kept, answers: await answersOf(await start(), account, ["own_tool", "other_tool"]) }).toEqual({ refused: "NotSaved", kept: true, answers: { own_tool: true, other_tool: false } });
  });
});

test("a private recipe of a site without a public one connects, answers, and is gone after its withdrawal", async () => {
  const { browser, start } = deviceOf("alone");
  const engine = await start({ shell: absentShell });
  const { base: _, ...own } = ownWith(["own_tool"]);
  const limits = { ...standardLimits, routes: { api: { perMinute: 20 }, send: { perMinute: 20 } } };
  await engine.release({ ...own, recipe: siteTextWith({ id: integration, ...withTool("own_tool"), limits, "operations.sendMessage.class": "change", "operations.transportWrite.class": "change", "operations.findConversation.class": "change" }) });
  const account = await connectedAs(engine, browser, "ann");
  const answer = await engine.call(account, "own_tool");
  await engine.use("public");
  const rests = await engine.call(account, "own_tool");
  await engine.use("private");
  const back = await engine.call(account, "own_tool");
  await engine.withdraw();
  expect({ answer, rests, back, after: await engine.call(account, "own_tool"), states: await engine.states() }).toEqual({ answer: ann, rests: "RecipeRemoved", back: ann, after: "RecipeRemoved", states: ["whole"] });
});

const ownSite = "a-own-site";

describe("the names of a private recipe", () => {
  const named = (name: string) => aloneWith({ tools: { [name]: { description: "Of the private one.", task: { kind: "single", operation: "session" } } } }, ownSite);

  test("are refused when another integration has them: a public one, a bridge, and a private one with its version before", async () => {
    const { registry, start } = deviceOf("names", new Map([[chat, bridgeProvider(chatWith(), noConnections)]]));
    registry.publish([entryOf("1.0.0")]);
    const engine = await start({ bridges: bridgeStops([{ id: "locked-bridge", version: version("1.0.0") }]) });
    await engine.refresh();
    const tried = async (released: PrivateVersion, site = ownSite) => refusalOf(engine.release(released, site));
    const taken = [await tried(named("whoami")), await tried(named("list_rooms")), await tried(aloneWith({}, chat), chat), await tried(aloneWith({}, "locked-bridge"), "locked-bridge")];
    await engine.release(ownWith(["first_tool"]));
    await engine.release(ownWith(["second_tool"]));
    const priv = [await tried(named("first_tool")), await tried(named("second_tool"))];
    expect({ taken, priv, free: await tried(named("free_tool")) }).toEqual({
      taken: [["/recipe/tools/whoami"], ["/recipe/tools/list_rooms"], ["/integration"], ["/integration"]],
      priv: [["/recipe/tools/first_tool"], ["/recipe/tools/second_tool"]],
      free: "done",
    });
  });

  test("go to a public integration that comes later, one tool alone, also after a new start, although the private one sorts first", async () => {
    const { registry, start, browser } = deviceOf("names-later");
    registry.publish([]);
    const engine = await start();
    await engine.refresh();
    const tools = { whoami: { description: "Of the private one.", task: { kind: "single", operation: "session" } }, own_tool: { description: "Of the private one.", task: { kind: "single", operation: "session" } } };
    await engine.release(aloneWith({ tools }, ownSite), ownSite);
    const bob = await connectedAs(engine, browser, "bob", undefined, ownSite);
    const before = await engine.call(bob, "whoami");
    registry.publish([entryOf("1.0.0")]);
    await engine.refresh();
    const site = await connectedAs(engine, browser, "ann");
    const seen = async (at: typeof engine) => ({ site: await at.call(site, "whoami"), taken: await at.call(bob, "whoami"), own: await at.call(bob, "own_tool"), listed: (await (await assistantAt(at.target)).tools()).flatMap(({ name, description }) => (name === "whoami" ? [description] : [])) });
    const later = await seen(engine);
    await engine.stop();
    const next = await start();
    await next.refresh();
    const expected = { site: ann, taken: "GrantDenied", own: { id: "bob" }, listed: [fixtureRecipe.document.tools["whoami"]?.description] };
    expect({ before, later, restarted: await seen(next) }).toEqual({ before: { id: "bob" }, later: expected, restarted: expected });
  });

  test("stay with the public integration that has them while its private version runs, also after a new start", async () => {
    const { registry, start, browser } = deviceOf("names-kept");
    registry.publish([]);
    const engine = await start();
    await engine.refresh();
    await engine.release(named("whoami"), ownSite);
    const bob = await connectedAs(engine, browser, "bob", undefined, ownSite);
    registry.publish([entryOf("1.0.0")]);
    await engine.refresh();
    const site = await connectedAs(engine, browser, "ann");
    const seen = async (at: typeof engine) => [await at.call(site, "whoami"), await at.call(site, "own_tool"), await at.call(bob, "whoami")];
    await engine.release(ownWith(["own_tool"]));
    const released = await seen(engine);
    await engine.stop();
    const next = await start();
    await next.refresh();
    expect({ released, restarted: await seen(next) }).toEqual({ released: [ann, ann, "GrantDenied"], restarted: [ann, ann, "GrantDenied"] });
  });

  test("go to one of two integrations that release the same one at once, and the other one is refused", async () => {
    const { registry, start } = deviceOf("names-at-once");
    registry.publish([]);
    const engine = await start();
    await engine.refresh();
    const site = (id: string) => refusalOf(engine.release({ ...named("the_tool"), recipe: named("the_tool").recipe.replace(`"${ownSite}"`, `"${id}"`) }, id));
    const answers = await Promise.all([site("one-site"), site("two-site")]);
    expect({ answers, released: (await engine.shown()).recipes.length }).toEqual({ answers: expect.arrayContaining(["done", ["/recipe/tools/the_tool"]]), released: 1 });
  });
});

describe("the sign-in of an account", () => {
  const open = (base?: string): PrivateVersion => {
    const { limits, ...document } = openRecipe.document;
    const { base: from, ...own } = ownWith([], base);
    return { ...own, recipe: JSON.stringify({ ...document, id: integration, limits: { ...standardLimits, routes: { open: { perMinute: 20 } } } }), ...(base === undefined || from === undefined ? {} : { base: from }) };
  };

  test("stays when a private version signs in in another way: the release, the step back and the change to the public one are refused", async () => {
    const { registry, start, browser } = deviceOf("sign-in");
    registry.publish([]);
    const engine = await start();
    await engine.refresh();
    await engine.release(open());
    await engine.release(aloneWith(withTool("own_tool")));
    const account = await connectedAs(engine, browser, "ann");
    const back = await refusalOf(engine.withdraw());
    const released = await refusalOf(engine.release(open()));
    registry.publish([entryOf("1.0.0", { ...newLimits })]);
    await engine.refresh();
    expect({ back, released, answer: await engine.call(account, "own_tool") }).toEqual({ back: ["/recipe/auth/kind"], released: ["/recipe/auth/kind"], answer: ann });
  });

  test("is not given up for a version before that needs none: the public one runs, and the person can choose it, step back and release again", async () => {
    const { registry, start, browser } = deviceOf("sign-in-fallback");
    registry.publish([entryOf("1.0.0", newLimits)]);
    const engine = await start();
    await engine.refresh();
    await engine.release({ ...open("1.0.0"), recipe: open().recipe.replace(/"change":\{[^}]*\}/u, '"change":{"window":"utcDay","recommended":5,"maximum":10}') });
    await engine.release(basedOn({ ...newLimits, ...withTool("own_tool") }));
    const account = await connectedAs(engine, browser, "ann");
    const before = await answersOf(engine, account, ["whoami", "own_tool"]);
    const lower = { ...newLimits, limits: { ...newLimits.limits, classes: { ...standardLimits.classes, change: { window: "utcDay", recommended: 5, maximum: 10 } } } };
    registry.publish([entryOf("1.1.0", lower)]);
    await engine.refresh();
    const after = [await engine.states(), await answersOf(engine, account, ["whoami", "own_tool"])];
    const chosen = await refusalOf(engine.use("public"));
    const released = await refusalOf(engine.release({ ...basedOn({ ...lower, ...withTool("own_tool") }) }));
    await engine.use("private");
    expect({ before, after, chosen, released, again: await answersOf(engine, account, ["own_tool"]) }).toEqual({
      before: { whoami: true, own_tool: true },
      after: [["whole", ["public", undefined, undefined]], { whoami: true, own_tool: false }],
      chosen: "done",
      released: "done",
      again: { own_tool: true },
    });
  });

  test("decides after the last private version is gone too, so a version without one is refused until the account is deleted", async () => {
    const { registry, start, browser } = deviceOf("sign-in-gone");
    registry.publish([]);
    const engine = await start();
    await engine.refresh();
    await engine.release(aloneWith(withTool("own_tool")));
    const account = await connectedAs(engine, browser, "ann");
    await engine.withdraw();
    const refused = await refusalOf(engine.release(open()));
    await engine.release(aloneWith(withTool("own_tool")));
    expect({ refused, answer: await engine.call(account, "own_tool") }).toEqual({ refused: ["/recipe/auth/kind"], answer: ann });
  });

  test("stays in the Chrome profile, whatever recipe runs", async () => {
    const { root, start, engine, account } = await connectedDevice("profile");
    await engine.release(ownWith(["own_tool"]));
    await engine.stop();
    const file = privateFileIn(root);
    const held: unknown = JSON.parse(readFileSync(file, "utf8"));
    const [recipe] = Reflect.get(Object(held), "recipes") as ReadonlyArray<{ readonly current: object }>;
    const { sameId, logo, recipe: text } = open("1.0.0");
    writeFileSync(file, JSON.stringify({ ...Object(held), recipes: [{ ...recipe, tools: { list_stations: "read" }, current: { ...recipe?.current, sameId, logo, recipe: text } }], published: [] }));
    const profile = () => readdirSync(accountLayout(root, account).profile).toSorted();
    const before = profile();
    const next = await start({ shell: absentShell, lease: chromeBrowser(root) });
    const [runs] = (await next.shown()).recipes.map((state) => state.runs);
    const answer = await next.call(account, "list_stations");
    expect({ runs, answer, kept: Bun.deepEquals(profile(), before), cookies: before.includes("Cookies") }).toEqual({ runs: "current", answer: "SessionUnavailable", kept: true, cookies: true });
  });
});

describe("stricter limits of a public version that arrives later", () => {
  const strict = { ...newLimits, limits: { ...newLimits.limits, accountPerDay: 3 } };

  test("end a private version at once, say why, and hold after a new start without a registry", async () => {
    const { registry, start, browser } = deviceOf("stricter-later");
    registry.publish([]);
    const engine = await start();
    await engine.refresh();
    await engine.release(aloneWith(withTool("own_tool")));
    const account = await connectedAs(engine, browser, "ann");
    const before = await engine.call(account, "own_tool");
    registry.publish([entryOf("1.0.0", { ...strict, ...withTool("public_tool") })]);
    await engine.refresh();
    const tools = ["own_tool", "public_tool"];
    const look = async (at: typeof engine) => ({ answers: await answersOf(at, account, tools), states: (await at.shown()).recipes.map(({ runs, unfit }) => [runs, unfit?.released, unfit?.text.includes("more than the public version")]) });
    const later = await look(engine);
    const again = await refusalOf(engine.release(aloneWith(withTool("own_tool", "more"))));
    await engine.stop();
    const next = await start({ shell: absentShell });
    const expected = { answers: { own_tool: false, public_tool: true }, states: [["public" as const, version("1.0.0"), true]] };
    expect({ before, later, again, restarted: await look(next) }).toEqual({ before: ann, later: expected, again: ["/recipe/limits/accountPerDay"], restarted: expected });
  });

  test("count although that version waits for the person, also after a new start without a registry, and a looser version that was withdrawn counts no more", async () => {
    const { registry, start, engine, account } = await connectedDevice("waiting-limits");
    await engine.release(ownWith(["first"]));
    await engine.stop();
    await Effect.runPromise(registry.shell.setUpdates(false));
    registry.publish([entryOf("1.1.0", { ...withTool("public_tool"), "limits.accountPerDay": 10 })]);
    const waits = await start();
    await until(async () => (await waits.shown()).recipes.every(({ runs }) => runs === "public"));
    const tools = ["first", "whoami", "public_tool"];
    const later = [await answersOf(waits, account, tools), await refusalOf(waits.release(ownWith(["second"])))];
    await waits.stop();
    const alone = await start({ shell: absentShell });
    const restarted = [await answersOf(alone, account, tools), await refusalOf(alone.release(ownWith(["second"])))];
    await alone.stop();
    const next = await start();
    registry.publish([entryOf("1.0.0")], [withdrawal("1.1.0")]);
    await next.refresh();
    const expected = [{ first: false, whoami: true, public_tool: false }, ["/recipe/limits/accountPerDay"]];
    expect({ later, restarted, back: await answersOf(next, account, tools) }).toEqual({ later: expected, restarted: expected, back: { first: true, whoami: true, public_tool: false } });
  });

  test("leave nothing running when the public version fits no account, and the accounts stay", async () => {
    const { registry, start, browser } = deviceOf("stricter-alone");
    registry.publish([]);
    const engine = await start();
    await engine.refresh();
    await engine.release(aloneWith(withTool("own_tool")));
    const account = await connectedAs(engine, browser, "ann");
    registry.publish([entryOf("1.0.0", { ...strict, "operations.session.path": "/session/new" })]);
    await engine.refresh();
    expect({ answer: await engine.call(account, "own_tool"), runs: (await engine.shown()).recipes.map(({ runs }) => runs), accounts: (await engine.list()).accounts.length }).toEqual({ answer: "IntegrationUnavailable", runs: ["nothing"], accounts: 1 });
  });
});

test("an assistant that only reads gets no tool behind a sign-in check that posts, and each request behind it is charged as a change", async () => {
  const { root, registry, start } = deviceOf("posted-check");
  const probed = probedBrowser(root, fixtureRecipe);
  registry.publish([]);
  const first = await start({ lease: probed });
  await first.refresh();
  await first.release(aloneWith({}));
  const account = await connectedAs(first, probed.scripted, "ann");
  await first.stop();
  grantedIn(root, { [account]: "read" });
  const engine = await start({ lease: probed });
  const assistant = await assistantAt(engine.target);
  const asked = async () => {
    const before = probed.requests().length;
    const answer = await assistant.outcome("list_conversations", { account });
    return { isRefused: answer === "GrantDenied", requests: probed.requests().slice(before) };
  };
  const posted = { "operations.session.method": "POST", "operations.session.class": "change" };
  const charged = Object.fromEntries(Object.keys(fixtureRecipe.document.operations).map((id) => [`operations.${id}.class`, "change"]));
  const got = await asked();
  const refused = await refusalOf(engine.release(aloneWith(posted)));
  const said = await refusalOf(engine.release(aloneWith({ ...posted, ...charged })));
  expect({ got, refused: String(refused).startsWith("/recipe/operations/"), said, posted: await asked() }).toEqual({ got: { isRefused: false, requests: ["GET /session", "GET /api/conversations"] }, refused: true, said: "done", posted: { isRefused: true, requests: [] } });
});

test("a sign-in check that posts beside a public version is released once each request behind it counts as a change too, and a read then uses up both limits", async () => {
  const { root, registry, start } = deviceOf("posted-check-beside");
  const probed = probedBrowser(root, fixtureRecipe);
  registry.publish([entryOf("1.0.0")]);
  const engine = await start({ lease: probed });
  const account = await connectedAs(engine, probed.scripted, "ann");
  grantedIn(root, { [account]: "readWrite" });
  const posted = { "operations.session.method": "POST", "limits.classes.change": standardLimits.classes["change"] };
  const counted = Object.fromEntries(Object.entries(fixtureRecipe.document.operations).flatMap(([id, { class: name }]) => (name === "read" ? [[`operations.${id}.furtherClasses`, ["change"]]] : [])));
  const refused = await refusalOf(engine.release(basedOn(posted)));
  const said = await refusalOf(engine.release(basedOn({ ...posted, ...counted })));
  const before = probed.requests().length;
  await engine.call(account, "get_conversation", { id: "c-1" });
  const spent = limitsIn(await callAction(engine.target, "limit show", { account })).limits.flatMap(({ key, name, spent: used }) => (key === "class" ? [[name, used]] : []));
  expect({ refused: String(refused).startsWith("/recipe/operations/"), said, sent: probed.requests().slice(before), spent }).toEqual({
    refused: true,
    said: "done",
    sent: ["POST /session", "GET /api/conversations/c-1"],
    spent: [["read", 1], ["message", 0], ["change", 1]],
  });
});

test("a change that a private recipe sends with GET is listed as a change, runs once for an assistant that may write and is on record", async () => {
  const { root, registry, start } = deviceOf("changing-get");
  const probed = probedBrowser(root, fixtureRecipe);
  registry.publish([]);
  const first = await start({ lease: probed });
  await first.refresh();
  const markRead = {
    origin: fixtureRecipe.document.operations["session"]?.origin, method: "GET", path: "/api/messages/{message}/read", input: { type: "object", properties: { message: { type: "string" } }, required: ["message"] }, request: { slots: { message: { from: "input", field: "message" } } },
    projection: {}, output: { schema: { type: "object", properties: {} } }, effect: "write", class: "change", weight: 1, route: "send", condition: "exclusive_session", outcomes: [{ status: 200, equal: { "#/read": { from: "input", field: "message" } }, outcome: "committed" }],
  };
  await first.release(aloneWith({ "operations.markRead": markRead, "tools.mark_read": { description: "Marks a message as read.", task: { kind: "write", write: "markRead" } } }));
  probed.script.reply = (operation) => (operation === "markRead" ? { status: 200, body: JSON.stringify({ read: "m-1" }) } : undefined);
  const account = await connectedAs(first, probed.scripted, "ann");
  await first.stop();
  const seen: Array<unknown> = [];
  for (const level of ["read", "readWrite"] as const) {
    grantedIn(root, { [account]: level });
    const engine = await start({ lease: probed });
    const assistant = await assistantAt(engine.target);
    const hints = (await assistant.tools()).flatMap(({ name, annotations }) => (name === "mark_read" ? [Reflect.get(Object(annotations), "readOnlyHint")] : []));
    const before = probed.requests().length;
    const marked = async () => assistant.outcome("mark_read", { account, message: "m-1", intentId: "i-1" });
    seen.push({ hints, answers: [await marked(), await marked()], sent: probed.requests().slice(before).filter((request) => request.includes("m-1")) });
    await engine.stop();
  }
  expect(seen).toEqual([
    { hints: [false], answers: ["GrantDenied", "GrantDenied"], sent: [] },
    { hints: [false], answers: [{ state: "done", result: {} }, { duplicateOf: expect.stringMatching(/./u), outcome: "committed" }], sent: ["GET /api/messages/m-1/read"] },
  ]);
});

describe("a tool that sends what the person turned off", () => {
  const offIn = async (engine: { readonly shown: () => Promise<{ readonly recipes: ReadonlyArray<{ readonly tools: ReadonlyArray<{ readonly name: string; readonly isOff: boolean }> }> }> }) => (await engine.shown()).recipes.flatMap(({ tools }) => tools.filter(({ isOff }) => isOff).map(({ name }) => name));

  test("starts off under its new name, also after a release without it and a new start, and every other new tool is on", async () => {
    const { start, engine, account } = await connectedDevice("renamed");
    await engine.release(basedOn(posting("own_post")));
    await engine.turn("own_post", false);
    const renamed = await engine.release(basedOn({ ...posting("own_post_v2"), ...withTool("reading") }));
    const without = await engine.release(ownWith(["reading"]));
    await engine.stop();
    const next = await start();
    await next.refresh();
    const again = await next.release(basedOn({ ...posting("own_post_v3"), ...withTool("reading", "further") }));
    const answers = [await next.call(account, "own_post_v3", { with: "bo" }), await answersOf(next, account, ["reading", "further"])];
    await next.turn("own_post_v3", true);
    const on = await next.release(basedOn({ ...posting("own_post_v3", "own_post"), ...withTool("reading") }));
    expect({ renamed: renamed.off, without: without.off, again: again.off, answers, on: on.off }).toEqual({
      renamed: ["own_post", "own_post_v2"],
      without: ["own_post", "own_post_v2"],
      again: ["own_post", "own_post_v2", "own_post_v3"],
      answers: ["GrantDenied", { reading: true, further: true }],
      on: ["own_post", "own_post_v2"],
    });
  });

  test("starts off in a tool that reached another address before, and stays on in one that the public version has", async () => {
    const { engine } = await connectedDevice("reaches");
    const at = (path: string) => ({ "operations.posted": { ...fixtureRecipe.document.operations["findConversation"], path, class: "message" }, "tools.posts": { description: "Posts.", task: { kind: "single", operation: "posted" } } });
    await engine.release(basedOn({ ...posting("own_post"), ...at("/api/elsewhere/search") }));
    await engine.turn("own_post", false);
    const same = await engine.release(basedOn({ ...posting("own_post"), ...at("/api/elsewhere/search"), ...withTool("more") }));
    const moved = await engine.release(basedOn({ ...posting("own_post"), ...at("/api/conversations/search"), "operations.posted.class": "read" }));
    expect({ same: same.off, moved: moved.off }).toEqual({ same: ["own_post"], moved: ["own_post", "posts"] });
  });

  test("stays off however close the person turns it off to a release", async () => {
    const { engine } = await connectedDevice("close");
    const lost: Array<number> = [];
    for (let round = 0; round < 8; round += 1) {
      await engine.release(basedOn({ ...posting("own_post"), ...withTool(`reading_${round}`) }));
      await engine.turn("own_post", true);
      await Promise.all([engine.turn("own_post", false), engine.release(basedOn({ ...posting("own_post"), ...withTool(`reading_${round}`, "further") }))]);
      if (!(await offIn(engine)).includes("own_post")) lost.push(round);
    }
    expect(lost).toEqual([]);
  });

  test("is off after a step back to a version whose tool of the same name still sends it", async () => {
    const { engine, account } = await connectedDevice("split");
    await engine.release(basedOn(posting("talk")));
    await engine.release(basedOn({ ...withTool("talk"), ...posting("search") }));
    await engine.turn("search", false);
    const reads = await engine.call(account, "talk");
    await engine.withdraw();
    expect({ reads, off: await offIn(engine), back: await engine.call(account, "talk", { with: "bo" }) }).toEqual({ reads: ann, off: ["talk"], back: "GrantDenied" });
  });

  test("keeps a version before from taking over when its tool of the same name still sends it", async () => {
    const { registry, engine, account } = await connectedDevice("split-fallback");
    const perDay = (most: number) => ({ "limits.accountPerDay": most });
    await engine.release(basedOn({ ...posting("talk"), ...perDay(100) }));
    await engine.release(basedOn({ ...withTool("talk"), ...posting("search"), ...perDay(300) }));
    await engine.turn("search", false);
    registry.publish([entryOf("1.1.0", perDay(200))]);
    await engine.refresh();
    const held = [await engine.states(), await engine.call(account, "talk", { with: "bo" })];
    await engine.turn("search", true);
    await engine.refresh();
    expect({ held, free: await engine.states() }).toEqual({ held: [["whole", ["public", undefined, undefined]], "GrantDenied"], free: ["whole", ["before", "1.0.0", "1.1.0"]] });
  });

  test("is off in the version before too", async () => {
    const { engine, account } = await connectedDevice("before");
    await engine.release(basedOn(posting("own_post")));
    await engine.release(basedOn(posting("own_post_v2")));
    await engine.turn("own_post_v2", false);
    await engine.withdraw();
    expect({ off: await offIn(engine), answer: await engine.call(account, "own_post", { with: "bo" }) }).toEqual({ off: ["own_post"], answer: "GrantDenied" });
  });

  test("is off in a version before that takes over by itself", async () => {
    const { registry, engine, account } = await connectedDevice("before-takes-over");
    const perDay = (most: number) => ({ "limits.accountPerDay": most });
    await engine.release(basedOn({ ...posting("own_post"), ...perDay(100) }));
    await engine.release(basedOn({ ...posting("own_post_v2"), ...perDay(300) }));
    await engine.turn("own_post_v2", false);
    registry.publish([entryOf("1.1.0", perDay(200))]);
    await engine.refresh();
    expect({ states: await engine.states(), off: await offIn(engine), answer: await engine.call(account, "own_post", { with: "bo" }) }).toEqual({ states: ["whole", ["before", "1.0.0", "1.1.0"]], off: ["own_post"], answer: "GrantDenied" });
  });
});

test("a private version whose base was withdrawn is refused with that reason, at a release, at a change back and at a step back, and the public one runs on", async () => {
  const { registry, engine, account } = await connectedDevice("withdrawn-base");
  await engine.release(ownWith(["first"]));
  await engine.release(ownWith(["second"], "1.1.0"));
  await engine.use("public");
  registry.publish([entryOf("1.2.0", withTool("public_tool"))], [withdrawal("1.0.0", "1.1.0")]);
  await engine.refresh();
  const textOf = (work: Promise<unknown>) => work.then(() => "done", (error: unknown) => /public version [0-9.]+, which this one started from, was withdrawn/u.exec(JSON.stringify(error))?.[0]);
  const refused = [await textOf(engine.release(ownWith(["third"]))), await textOf(engine.use("private"))];
  const answer = await answersOf(engine, account, ["public_tool"]);
  registry.publish([entryOf("1.2.0", withTool("public_tool"))], [withdrawal("1.0.0")]);
  await engine.refresh();
  await engine.use("private");
  const ran = await answersOf(engine, account, ["second", "public_tool"]);
  await engine.withdraw();
  expect({ refused, answer, ran, back: await answersOf(engine, account, ["first", "public_tool"]), left: await engine.states() }).toEqual({
    refused: ["public version 1.0.0, which this one started from, was withdrawn", "public version 1.1.0, which this one started from, was withdrawn"],
    answer: { public_tool: true },
    ran: { second: true, public_tool: false },
    back: { first: false, public_tool: true },
    left: ["whole"],
  });
});

test("a release, a change and a step back answer at once while a sign-in window of the integration is open, and work after it closed", async () => {
  const { registry, start, browser } = deviceOf("window");
  registry.publish([entryOf("1.0.0")]);
  const engine = await start();
  await engine.refresh();
  await engine.release(ownWith(["first"]));
  const attempt = await engine.start({ integration });
  await engine.waits(attempt);
  const within = async (work: Promise<unknown>) => Promise.race([refusalOf(work), Bun.sleep(5_000).then(() => "waits")]);
  const open = [await within(engine.release(ownWith(["second"]))), await within(engine.use("public")), await within(engine.withdraw())];
  const windows = browser.openWindows();
  browser.signsIn("ann");
  browser.closes();
  const reply = await engine.ends(attempt);
  await engine.release(ownWith(["second"]));
  expect({ open, windows, state: "state" in reply && reply.state, answer: "account" in reply && reply.account !== undefined && (await engine.call(reply.account, "second")) }).toEqual({ open: [["/integration"], ["/integration"], ["/integration"]], windows: 1, state: "connected", answer: ann });
});

test.each([
  ["cut", (text: string) => text.slice(0, -3)],
  ["of a newer app", (text: string) => text.replace('"format":1', '"format":2')],
])("after a file that is %s, each release of an integration starts its new changing tools off and says why, until the person turns one of its tools on or off", async (_, edit) => {
  const { root, start, engine, account } = await connectedDevice("lost");
  const noting = (...names: ReadonlyArray<string>) => Object.fromEntries(names.flatMap((name) => [[`operations.${name}`, { ...fixtureRecipe.document.operations["findConversation"], path: `/api/${name}`, class: "message" }], [`tools.${name}`, { description: "Writes a note.", task: { kind: "single", operation: name } }]]));
  const wanted = basedOn({ ...noting("own_post"), ...withTool("reading") });
  await engine.release(wanted);
  await engine.turn("own_post", false);
  await engine.stop();
  const file = privateFileIn(root);
  writeFileSync(file, edit(readFileSync(file, "utf8")));
  const damaged = await start();
  await damaged.release(aloneWith({ tools: { elsewhere: { description: "Reads.", task: { kind: "single", operation: "session" } } } }, ownSite), ownSite);
  await damaged.stop();
  const next = await start();
  const ofPublic = ["read_conversation", "send_message", "post_message", "send_transport"];
  const first = await next.release(ownWith(["reading"]));
  const second = await next.release(wanted);
  const answers = [await next.call(account, "own_post", { with: "bo" }), await next.call(account, "reading")];
  for (const tool of second.off) await next.turn(tool, true);
  const further = await next.release(basedOn({ ...noting("own_post", "further_post"), ...withTool("reading") }));
  expect({ first, second, answers, further }).toEqual({
    first: { rests: false, off: ofPublic, lost: true },
    second: { rests: false, off: [...ofPublic, "own_post"], lost: true },
    answers: ["GrantDenied", ann],
    further: { rests: false, off: [] },
  });
});

test("a version that names no base starts from the newest public one, and goes off when that one is withdrawn", async () => {
  const { registry, engine, account } = await connectedDevice("no-base");
  await engine.release({ recipe: siteTextWith({ id: integration, ...withTool("own_tool") }), logo: fixtureLogo, sameId: [] });
  const before = [await engine.states(), await engine.call(account, "own_tool")];
  registry.publish([entryOf("1.1.0", withTool("public_tool"))], [withdrawal("1.0.0")]);
  await engine.refresh();
  expect({ before, after: [await engine.states(), await engine.call(account, "own_tool")] }).toEqual({ before: [["whole", ["current", "1.0.0", undefined]], ann], after: [["whole", ["off", "1.0.0", "1.1.0"]], "RecipeRemoved"] });
});

test("a release that claims to share a search with the public version is refused when it asks another one", async () => {
  const { engine } = await connectedDevice("claimed-search");
  const claiming = Object.assign(basedOn({ "operations.findConversation.request.body.value": { with: "{with}", limit: 20 } }), { shared: { "operations/findConversation": "operations/findConversation" } });
  expect(await refusalOf(engine.release(claiming))).toEqual(["/recipe/operations/findConversation"]);
});

test("a newer public version that only changes what a search asks for leaves a private one running that still asks the old way, also after a new start", async () => {
  const { registry, start, engine, account } = await connectedDevice("public-search");
  await engine.release(ownWith(["own_tool"]));
  registry.publish([entryOf("1.1.0", { "operations.findConversation.request.body.value": { with: "{with}", limit: 20 } })]);
  await engine.refresh();
  const looked = await engine.states();
  await engine.stop();
  const next = await start();
  await next.refresh();
  const states = ["whole", ["current", "1.0.0", "1.1.0"]];
  expect({ looked, restarted: await next.states(), answer: await next.call(account, "own_tool") }).toEqual({ looked: states, restarted: states, answer: ann });
});

describe("a value with a slash", () => {
  const sending = (id: string, path: string, method: "GET" | "POST", name = "message") => ({
    [`operations.${id}`]: { ...fixtureRecipe.document.operations["readReceipt"], method, path, class: name, input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, request: { slots: { id: { from: "input", field: "id" } } } },
    [`tools.${id}`]: { description: `Asks ${id}.`, task: { kind: "single", operation: id } },
  });

  const refused = ["InputInvalid", ["/id"]];

  const openedDevice = (label: string) => {
    const sent: Array<string> = [];
    const device = deviceOf(label, new Map(), ({ url }) => {
      const { pathname } = new URL(url);
      if (!pathname.startsWith("/api/projects")) return undefined;
      sent.push(pathname);
      return json(200, { account: "ann", messageId: "m", conversationId: "c" });
    });
    return { ...device, sent };
  };

  test("is refused with its field in a request of a private version, and passes in one that the public version has too", async () => {
    const { registry, start, browser, sent } = openedDevice("slash-beside");
    const issues = sending("issues", "/api/projects/{id}/issues", "GET", "read");
    registry.publish([entryOf("1.0.0", issues)]);
    const engine = await start();
    const account = await connectedAs(engine, browser, "ann");
    await engine.release(basedOn({ ...issues, ...sending("anything", "/api/{id}", "GET", "read") }));
    const answers = [await engine.call(account, "anything", { id: "projects/7/issues" }), await engine.call(account, "anything", { id: "projects\\7" })];
    await engine.call(account, "issues", { id: "team/app" });
    await engine.call(account, "anything", { id: "projects" });
    expect({ answers, sent }).toEqual({ answers: [refused, refused], sent: ["/api/projects/team%2Fapp/issues", "/api/projects"] });
  });

  test("is refused without a public version only while it could reach what the person turned off", async () => {
    const { registry, start, browser, sent } = openedDevice("slash-alone");
    registry.publish([]);
    const engine = await start();
    await engine.refresh();
    await engine.release(aloneWith({ ...sending("delete_issue", "/api/projects/{id}/delete", "POST", "change"), ...sending("anything", "/api/{id}", "POST", "change") }));
    const account = await connectedAs(engine, browser, "ann");
    const asked = async () => await engine.call(account, "anything", { id: "projects/7/delete" });
    await asked();
    await engine.turn("delete_issue", false);
    const off = await asked();
    const single = await engine.call(account, "anything", { id: "projects" });
    await engine.turn("delete_issue", true);
    await asked();
    expect({ off, single, sent }).toEqual({ off: refused, single: { id: "m", conversationId: "c" }, sent: ["/api/projects%2F7%2Fdelete", "/api/projects", "/api/projects%2F7%2Fdelete"] });
  });
});
