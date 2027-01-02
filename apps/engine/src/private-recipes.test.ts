import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { standardLimits } from "@ownmcp.dev/format/limits";
import { RecipeVersion } from "@ownmcp.dev/format/registry";
import { Effect, Schema } from "effect";
import { type ConnectEngine, connectedAs, connectEngineAt, type ConnectOptions, scriptedBrowser } from "../test/connect-engine.ts";
import { siteTextWith } from "../test/edited-recipe.ts";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureLogo, fixtureRecipe, integration } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, grantedIn, until } from "../test/registered-accounts.ts";
import { absentShell, entryOf, standInRegistry, withdrawal } from "../test/stand-in-registry.ts";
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

const withTool = (...names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [`tools.${name}`, { ...fixtureRecipe.document.tools["whoami"], description: `Reads the account, ${name}.` }]));

const ownWith = (names: ReadonlyArray<string>, base = "1.0.0"): PrivateVersion => ({ recipe: siteTextWith({ id: integration, ...withTool(...names) }), logo: fixtureLogo, sameId: [], base: { version: version(base), digest: "0" } });

const deviceOf = (label: string) => {
  const root = scratch(`private-${label}`);
  const browser = scriptedBrowser(root);
  const registry = standInRegistry(path.join(scratch(`private-files-${label}`), "1"));
  const start = async (options: ConnectOptions = {}, changed: (changes: RecipeChanges["Service"]) => RecipeChanges["Service"] = (changes) => changes) => {
    const made = Promise.withResolvers<PrivateRecipes>();
    const follow: RecipeFollower = (changes) => Effect.andThen(Effect.map(makePrivateRecipes(changed(changes)), made.resolve), followRegistry(changes));
    const engine = await connectEngineAt(root, browser, { shell: registry.shell, follow, ...options });
    engines.push(engine);
    const own = await made.promise;
    const refresh = () => callAction(engine.target, "integration refresh", {});
    const call = async (account: string, tool: string) => {
      const answer: unknown = await answerOf(actionOver(engine.target, "tool call", { tool, account, input: {} }));
      return Reflect.get(Object(answer), "result") ?? answer;
    };
    const release = (released: PrivateVersion) => Effect.runPromise(own.release(integration, released));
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
    expect({ off, restarted, back: await next.call(account, "own_tool") }).toEqual({ off: [gone, ["whole", ["off", "1.0.0", "1.1.0"]]], restarted: [gone, ["whole", ["off", "1.0.0", undefined]]], back: ann });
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
