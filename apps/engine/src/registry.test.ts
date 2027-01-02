import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import { IntegrationList, RegistryShown } from "@ownmcp.dev/contracts/grant";
import { RecipeVersion, signInDigest } from "@ownmcp.dev/format/registry";
import { ready, unavailable } from "@ownmcp.dev/mirror/credential";
import { Effect, Result, Schema, Stream } from "effect";
import { type ConnectEngine, connectedAs, connectEngineAt, type ConnectOptions, heldClock, scriptedBrowser } from "../test/connect-engine.ts";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { savedNewTools } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { fileCredentials } from "../test/mirror-start.ts";
import { actionOver, callAction, fixtureRecipe, integration } from "../test/platform-engine.ts";
import { probedBrowser } from "../test/probed-browser.ts";
import { answerOf, assistantAt, closeAll, gate, grantedIn, inRegistry, until } from "../test/registered-accounts.ts";
import { absentShell, entryOf, standInRegistry, withdrawal } from "../test/stand-in-registry.ts";
import { registryFile } from "./account-registry.ts";
import { Recipes } from "./accounts.ts";
import { bridgeStops } from "./bridge/stops.ts";
import { FenceStore } from "./platform.ts";
import type { RecipeFollower } from "./recipe-changes.ts";
import { recipeFileIn } from "./recipe-file.ts";
import { followRegistry } from "./registry.ts";
import { version } from "./version.ts";

const engines: Array<ConnectEngine> = [];

afterEach(async () => {
  await closeAll();
  for (const engine of engines.splice(0).reverse()) await engine.stop();
});

type Edits = Parameters<typeof siteRecipeWith>[0];

const otherRequest: Edits = { "operations.session.path": "/session/urn", "operations.session.subject": "#/account/urn", "operations.session.projection": { id: "#/account/urn" } };

const moreTools: Edits = { "tools.who_else": { ...fixtureRecipe.document.tools["whoami"], description: "Reads the account." } };

const decodeShown = Schema.decodeUnknownSync(Schema.toType(RegistryShown));
const decodeStatus = Schema.decodeUnknownSync(Schema.Struct({ registry: Schema.optionalKey(Schema.toType(RegistryShown)) }));

const d0 = signInDigest(siteRecipeWith({ id: integration }));

const deviceWith = <B extends Parameters<typeof connectEngineAt>[1]>(label: string, line: number, browserAt: (root: string) => B) => {
  const root = scratch(`registry-${label}`);
  const browser = browserAt(root);
  const registry = standInRegistry(path.join(scratch(`registry-files-${label}`), "1"), line);
  const start = async (options: ConnectOptions = {}) => {
    const engine = await connectEngineAt(root, browser, { shell: registry.shell, ...options });
    engines.push(engine);
    const refresh = async () => decodeShown(await callAction(engine.target, "integration refresh", {}));
    const status = async () => decodeStatus(await callAction(engine.target, "status show", {})).registry;
    const versions = async () => (await refresh()).integrations.map(({ version, needsNewerApp }) => [version, needsNewerApp]);
    const call = async (account: string, tool = "whoami", input = {}, intentId?: string) => {
      const answer = await answerOf(actionOver(engine.target, "tool call", { tool, account, input, ...(intentId === undefined ? {} : { intentId }) }));
      return typeof answer === "object" && answer !== null && "result" in answer ? answer.result : answer;
    };
    return { ...engine, refresh, status, versions, call };
  };
  return { root, browser, registry, start };
};

const deviceOf = (label: string, line = 1) => {
  const device = deviceWith(label, line, scriptedBrowser);
  return { ...device, requests: () => device.browser.site.requests().length };
};

const connectedDevice = async (label: string, entry = entryOf("1.0.0")) => {
  const device = deviceOf(label);
  device.registry.publish([entry]);
  const engine = await device.start();
  const account = await connectedAs(engine, device.browser, "ann", "Work");
  return { ...device, engine, account };
};

const refusals = async ({ target }: ConnectEngine, account: string) => {
  const told = new Set<string>();
  for (const [action, input] of [["account connect", { integration }], ["account connect", { account }], ["tool call", { tool: "whoami", account, input: {} }], ["limit show", { account }]] as const) {
    const reply = await actionOver(target, action, input);
    told.add(Result.isSuccess(reply) ? `${action} answers` : "reason" in reply.failure ? reply.failure.reason : reply.failure._tag);
  }
  return [...told];
};

const lockedKeyring = (root: string) => {
  let closed = true;
  const keyring = Effect.sync(() => (closed ? unavailable("ItemLocked") : ready));
  const fixture = { credentials: { ...fileCredentials(root), keyring }, unavailable: () => closed, cause: "ItemLocked" } satisfies ConnectOptions["fixture"];
  return { fixture, unlock: () => void (closed = false) };
};

const entryNamed = (id: string) => ({ ...entryOf("1.0.0", { id }), id });

describe("an empty device", () => {
  test("loads the integration when a person presses Connect, without another step, and its tools answer in the same run", async () => {
    const { browser, registry, start } = deviceOf("empty");
    registry.publish([entryOf("1.0.0")]);
    const engine = await start();
    const account = await connectedAs(engine, browser, "ann");
    expect({ answer: await engine.call(account), versions: await engine.versions() }).toEqual({ answer: { id: "ann" }, versions: [["1.0.0", false]] });
  });

  test("without a network answers Connect with IntegrationUnavailable, and Connect works once the network is back, without a restart", async () => {
    const { browser, registry, start } = deviceOf("offline");
    const engine = await start();
    const begun = Date.now();
    const offline = await engine.send({ integration });
    const soon = Date.now() - begun < 30_000;
    registry.publish([entryOf("1.0.0")]);
    const account = await connectedAs(engine, browser, "ann");
    expect({ offline, soon, answer: await engine.call(account), unknown: await engine.send({ integration: "nowhere" }) }).toEqual({
      offline: { error: "IntegrationUnavailable", reason: "not_loaded" },
      soon: true,
      answer: { id: "ann" },
      unknown: { error: "InputInvalid", paths: ["/integration"] },
    });
  });

  test("says that an integration needs a newer app when this one cannot load it, and installs no entry whose recipe has another id, while the others of the file work", async () => {
    const { registry, start } = deviceOf("unloadable");
    const engine = await start();
    registry.publish([{ ...entryOf("1.0.0"), recipe: "{}" }]);
    const newer = [await engine.send({ integration }), await engine.versions()];
    registry.publish([{ ...entryOf("1.0.0"), id: "other-site" }, entryOf("1.0.0")]);
    const { integrations } = await engine.refresh();
    expect({ newer, installed: integrations.map((site) => [site.integration, site.version]) }).toEqual({
      newer: [{ error: "IntegrationUnavailable", reason: "app_outdated" }, [[undefined, true]]],
      installed: expect.arrayContaining([[integration, "1.0.0"], ["other-site", undefined]]),
    });
  });

  test("stores 200 recipes together while an earlier write still runs", async () => {
    const { registry, start } = deviceOf("many");
    const engine = await start();
    const many = Array.from({ length: 200 }, (_, at) => entryNamed(`site-${at}`));
    const { rename } = promises;
    const paused = Promise.withResolvers<void>();
    let writes = 0;
    const slow = spyOn(promises, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("recipes.json")) {
        writes += 1;
        await paused.promise;
      }
      await rename(from, to);
    });
    const installed = async () => (await engine.status())?.integrations.filter((site) => site.version === "1.0.0").length;
    try {
      registry.publish(many);
      const early = (await engine.refresh()).integrations.length;
      paused.resolve();
      const isWhole = await until(async () => (await installed()) === many.length);
      expect({ early, isWhole, isTogether: writes < 5 }).toEqual({ early: 0, isWhole: true, isTogether: true });
    } finally {
      paused.resolve();
      slow.mockRestore();
    }
  }, 120_000);

  test("runs none of several recipes that the disk refuses together, and runs all once the disk takes them", async () => {
    const { root, registry, start } = deviceOf("several-refused");
    const engine = await start();
    const several = ["one-site", "two-site", "three-site"];
    const file = recipeFileIn(root);
    mkdirSync(path.join(`${file}.partial`, "inner"), { recursive: true });
    registry.publish(several.map(entryNamed));
    await engine.refresh();
    const during = await Promise.all(several.map((id) => engine.send({ integration: id })));
    rmSync(`${file}.partial`, { recursive: true });
    const after = (await engine.refresh()).integrations.filter(({ version }) => version !== undefined).length;
    expect({ during, after }).toEqual({ during: several.map(() => ({ error: "IntegrationUnavailable", reason: "not_saved" })), after: 3 });
  }, 30_000);

  test("no longer asks for a newer app once the registry has dropped the integration that needed it", async () => {
    const { registry, start } = deviceOf("dropped");
    const engine = await start();
    registry.publish([{ ...entryOf("1.0.0"), recipe: "{}" }]);
    const before = await engine.versions();
    registry.publish([], [withdrawal("1.0.0")]);
    expect({ before, after: await engine.versions(), connect: await engine.send({ integration }) }).toEqual({ before: [[undefined, true]], after: [], connect: { error: "InputInvalid", paths: ["/integration"] } });
  });

  test("goes on with a Connect as soon as the check that already runs brings the recipe, without waiting for another one", async () => {
    const { registry, start } = deviceOf("first-check");
    registry.publish([entryOf("1.0.0")]);
    const first = gate();
    let checks = 0;
    const refreshRegistry = Effect.suspend(() => (++checks === 1 ? Effect.andThen(first.wait, registry.shell.refreshRegistry) : Effect.never));
    const engine = await start({ shell: { ...registry.shell, refreshRegistry } });
    await first.reached;
    const connect = engine.send({ integration });
    await Bun.sleep(500);
    first.open();
    expect(await Promise.race([connect, Bun.sleep(15_000)])).toEqual(expect.objectContaining({ attempt: expect.any(String) }));
  }, 60_000);

  test("names the disk that refuses the recipe at Connect and in the status, and Connect works once the disk takes it", async () => {
    const { root, browser, registry, start } = deviceOf("refused-first");
    mkdirSync(path.join(`${recipeFileIn(root)}.partial`, "inner"), { recursive: true });
    registry.publish([entryOf("1.0.0")]);
    const engine = await start();
    const refused = [await engine.send({ integration }), (await engine.refresh()).failure, (await engine.status())?.failure];
    rmSync(`${recipeFileIn(root)}.partial`, { recursive: true });
    const later = (await engine.refresh()).failure;
    expect({ refused, later, account: typeof (await connectedAs(engine, browser, "ann")) }).toEqual({ refused: [{ error: "IntegrationUnavailable", reason: "not_saved" }, "storage", "storage"], later: undefined, account: "string" });
  }, 60_000);

  test("reads no recipe from a file whose bytes differ from their hash", async () => {
    const { registry, start } = deviceOf("damaged");
    registry.damage([entryOf("1.0.0")]);
    const engine = await start();
    expect(await engine.refresh()).toEqual(expect.objectContaining({ failure: "unanswered", integrations: [] }));
  });
});

describe("a bridge", () => {
  const whatsapp = { id: "whatsapp", version: RecipeVersion.make("1.2.0") };
  const line = { id: "line", version: RecipeVersion.make("1.2.0") };
  const deviceWithBridges = (label: string) => {
    const { root, registry, start } = deviceOf(label);
    const started = async (options: ConnectOptions = {}, versions = [whatsapp, line]) => {
      const bridges = bridgeStops(versions);
      const stopped = () => versions.filter(({ id }) => bridges.isStopped(id)).map(({ id }) => id);
      const ended: Array<{ readonly bridges: ReadonlyArray<string>; readonly stopped: ReadonlyArray<string> }> = [];
      const announced: Array<ReadonlyArray<string>> = [];
      const follow: RecipeFollower = (changes) =>
        Effect.gen(function* () {
          const { changes: heard } = yield* Recipes;
          yield* Effect.forkScoped(Stream.runForEach(heard, () => Effect.sync(() => announced.push(stopped()))));
          const withdraw: typeof changes.withdraw = (recipes, ids = []) => Effect.andThen(Effect.sync(() => ended.push({ bridges: ids, stopped: stopped() })), changes.withdraw(recipes, ids));
          yield* followRegistry({ ...changes, withdraw });
        });
      return { ...(await start({ bridges, follow, ...options })), stopped, ended, announced };
    };
    const stored = () => JSON.parse(readFileSync(recipeFileIn(root), "utf8")).withdrawn;
    return { root, registry, started, stored };
  };

  test.each([
    ["the entry has its id and a range with its version", withdrawal("1.1.0", "1.3.0", "whatsapp"), ["whatsapp"]],
    ["the entry has another id and a range with its version", withdrawal("1.1.0", "1.3.0", "other-site"), []],
    ["the entry has its id and an older version", withdrawal("1.0.0", "1.1.9", "whatsapp"), []],
  ])("stops only when id and version fit: %s", async (_, entry, stopped) => {
    const { registry, started } = deviceWithBridges("bridge-match");
    registry.publish([], [entry]);
    const engine = await started();
    await engine.refresh();
    expect(engine.stopped()).toEqual(stopped);
  });

  const listed = { ...entryOf("9.0.0", { id: "whatsapp" }), id: "whatsapp" };

  test("keeps its place when the registry lists a recipe with its id, and the other recipes of that list install", async () => {
    const { registry, started } = deviceWithBridges("bridge-listed");
    registry.publish([listed, entryOf("1.0.0")]);
    const { integrations } = await (await started()).refresh();
    expect(integrations.map(({ integration: id, version }) => [id, version])).toEqual([[integration, "1.0.0"]]);
  });

  test("takes its place from a recipe with its id that the device loaded before this version of the app, also without a network", async () => {
    const { registry, started } = deviceWithBridges("bridge-after-recipe");
    registry.publish([listed]);
    const former = await started({}, []);
    const before = (await former.refresh()).integrations.map(({ version }) => version);
    await former.stop();
    const engine = await started({ shell: absentShell });
    expect({ before, after: (await engine.status())?.integrations ?? [] }).toEqual({ before: ["9.0.0"], after: [] });
  });

  test("is off before its accounts end, once, and stays off after a restart without a network", async () => {
    const { registry, started, stored } = deviceWithBridges("bridge-restart");
    const engine = await started();
    registry.publish([], [withdrawal("1.2.0", "1.2.0", "whatsapp")]);
    await engine.refresh();
    await engine.refresh();
    await until(async () => stored() !== undefined);
    await engine.stop();
    const alone = await started({ shell: absentShell });
    expect({ ended: engine.ended, alone: alone.stopped() }).toEqual({ ended: [{ bridges: ["whatsapp"], stopped: ["whatsapp"] }], alone: ["whatsapp"] });
  });

  test("runs again when the next list leaves the entry out, also after a restart, and keeps its stop while a check fails", async () => {
    const { registry, started, stored } = deviceWithBridges("bridge-back");
    registry.publish([], [withdrawal("1.2.0", "1.2.0", "whatsapp")]);
    const engine = await started();
    await engine.refresh();
    registry.damage([]);
    await engine.refresh();
    const failed = { stopped: engine.stopped(), stored: stored().length };
    registry.publish([]);
    await engine.refresh();
    const back = engine.stopped();
    const heard = await until(async () => engine.announced.at(-1)?.length === 0 && engine.announced.some((ids) => ids.length > 0));
    await until(async () => stored().length === 0);
    await engine.stop();
    const alone = await started({ shell: absentShell });
    expect({ failed, back, heard, alone: alone.stopped() }).toEqual({ failed: { stopped: ["whatsapp"], stored: 1 }, back: [], heard: true, alone: [] });
  });

  test.each([
    ["a newer version that is withdrawn too", { id: "whatsapp", version: "1.3.0" }, ["whatsapp"]],
    ["an older version that is withdrawn too", { id: "whatsapp", version: "1.1.0" }, ["whatsapp"]],
    ["a newer version that is not withdrawn", { id: "whatsapp", version: "1.4.0" }, []],
    ["a withdrawn bridge that the former app did not have", { id: "signal", version: "2.0.0" }, ["signal"]],
  ])("follows the known withdrawals after a change of the app without a network: %s", async (_, { id, version: next }, stopped) => {
    const { registry, started, stored } = deviceWithBridges("bridge-app");
    registry.publish([], [withdrawal("1.1.0", "1.3.0", "whatsapp"), withdrawal("2.0.0", "2.0.0", "signal")]);
    const engine = await started();
    await engine.refresh();
    await until(async () => stored() !== undefined);
    await engine.stop();
    const alone = await started({ shell: absentShell }, [{ id, version: RecipeVersion.make(next) }]);
    expect(alone.stopped()).toEqual(stopped);
  });

  test("follows the next list without a network when it moves the range of a withdrawal", async () => {
    const { registry, started, stored } = deviceWithBridges("bridge-moved");
    const engine = await started();
    for (const version of ["1.2.0", "1.3.0"]) {
      registry.publish([], [withdrawal(version, version, "whatsapp")]);
      await engine.refresh();
      await until(async () => stored()?.[0]?.from === version);
    }
    await engine.stop();
    const versions = { former: whatsapp, next: { ...whatsapp, version: RecipeVersion.make("1.3.0") } };
    const former = await started({ shell: absentShell }, [versions.former]);
    await former.stop();
    const next = await started({ shell: absentShell }, [versions.next]);
    expect({ former: former.stopped(), next: next.stopped() }).toEqual({ former: [], next: ["whatsapp"] });
  }, 30_000);

  test("keeps the withdrawal of a bridge that only the next app has, also under a new registry line", async () => {
    const { registry, started, stored } = deviceWithBridges("bridge-foreign");
    registry.publish([], [withdrawal("2.0.0", "2.0.0", "signal")]);
    const engine = await started();
    await engine.refresh();
    await until(async () => stored() !== undefined);
    await engine.stop();
    const signal = [{ id: "signal", version: RecipeVersion.make("2.0.0") }];
    const same = await started({ shell: absentShell }, signal);
    await same.stop();
    const later = await started({ shell: absentShell, line: 2 }, signal);
    expect({ same: same.stopped(), later: later.stopped() }).toEqual({ same: ["signal"], later: ["signal"] });
  }, 30_000);

  test("stops at once although the disk refuses the change", async () => {
    const { root, registry, started } = deviceWithBridges("bridge-refused");
    mkdirSync(path.join(`${recipeFileIn(root)}.partial`, "inner"), { recursive: true });
    registry.publish([], [withdrawal("1.2.0", "1.2.0", "whatsapp")]);
    const engine = await started();
    const { failure } = await engine.refresh();
    expect({ failure, stopped: engine.stopped(), written: existsSync(recipeFileIn(root)) }).toEqual({ failure: "storage", stopped: ["whatsapp"], written: false });
  }, 30_000);
});

describe("the status of an integration", () => {
  const { logo } = entryOf("1.0.0");
  const looks = { integration, label: "Fixture site", logo };
  const auth = "browserSession";

  test("names its logo and its sign-in, and that it is switched off, also after a restart whose check fails", async () => {
    const { engine, registry, start } = await connectedDevice("switched-off");
    const on = (await engine.refresh()).integrations;
    registry.publish([entryOf("1.0.0")], [withdrawal("1.0.0")]);
    const off = (await engine.refresh()).integrations;
    await engine.stop();
    const offline = await start({ shell: { ...registry.shell, refreshRegistry: Effect.succeed({ line: 1, running: false, failure: "offline" }) } });
    expect({ on, off, offline: await offline.refresh() }).toEqual({
      on: [{ ...looks, auth, version: "1.0.0", needsNewerApp: false, switchedOff: false }],
      off: [{ ...looks, auth, needsNewerApp: false, switchedOff: true }],
      offline: { failure: "offline", integrations: [{ ...looks, auth, needsNewerApp: false, switchedOff: true }] },
    });
  });

  test("says that it is switched off on a device that never had it", async () => {
    const { registry, start } = deviceOf("never-installed");
    registry.publish([entryOf("1.0.0")], [withdrawal("1.0.0")]);
    const engine = await start();
    expect((await engine.refresh()).integrations).toEqual([{ ...looks, auth, needsNewerApp: false, switchedOff: true }]);
  });

  test("leaves its sign-in out when this app cannot read the recipe, and names its logo", async () => {
    const { registry, start } = deviceOf("unread");
    registry.publish([{ ...entryOf("1.0.0"), recipe: "{}" }]);
    const engine = await start();
    expect((await engine.refresh()).integrations).toEqual([{ ...looks, needsNewerApp: true, switchedOff: false }]);
  });
});

describe("a device with an account", () => {
  test("answers after a restart without a shell and without a network, and a stored withdrawal keeps the site off there", async () => {
    const { root, engine, account, registry, start, requests } = await connectedDevice("restart");
    await engine.stop();
    const alone = await start({ shell: absentShell });
    const answer = await alone.call(account);
    await alone.stop();
    const again = await start();
    registry.publish([entryOf("1.0.0")], [withdrawal("1.0.0")]);
    await again.refresh();
    const off = await again.call(account);
    await until(async () => readFileSync(recipeFileIn(root), "utf8").includes('"withdrawn":true'));
    await again.stop();
    const before = requests();
    const later = await start({ shell: absentShell });
    expect({ answer, off, later: await later.call(account), connect: await later.send({ account }), requests: requests() - before }).toEqual({ answer: { id: "ann" }, off: "RecipeRemoved", later: "RecipeRemoved", connect: { error: "RecipeRemoved" }, requests: 0 });
  });

  test("gets the real 1.0.4 after a foreign 999.0.0 with one more tool is withdrawn, and stays off while the only entry is another site", async () => {
    const { engine, account, registry, requests } = await connectedDevice("foreign", entryOf("999.0.0", moreTools));
    registry.publish([entryOf("1.0.4", otherRequest)], [withdrawal("999.0.0")]);
    const versions = await engine.versions();
    const before = requests();
    const off = await refusals(engine, account);
    const sent = requests() - before;
    registry.publish([entryOf("1.0.4")], [withdrawal("999.0.0")]);
    expect({ versions, off, sent, next: await engine.versions(), answer: await engine.call(account) }).toEqual({ versions: [[undefined, true]], off: ["app_outdated"], sent: 0, next: [["1.0.4", false]], answer: { id: "ann" } });
  });

  test("gets the installed version back when the next file leaves the withdrawal of all real versions out", async () => {
    const { engine, account, registry } = await connectedDevice("revoked");
    registry.publish([], [withdrawal("1.0.0", "1.0.9")]);
    await engine.refresh();
    const off = await refusals(engine, account);
    registry.publish([entryOf("1.0.0")]);
    await engine.refresh();
    expect([off, await engine.call(account)]).toEqual([["RecipeRemoved"], { id: "ann" }]);
  });

  test("keeps its recipe in each state of the account while a check fails, and gets the new one without a restart after the account is deleted", async () => {
    const next = entryOf("1.0.1", otherRequest);
    const states = {
      active: async () => {},
      paused: async (engine: ConnectEngine, account: string) => void (await callAction(engine.target, "account pause", { account })),
      signedOut: async (_: ConnectEngine, account: string, root: string) => void (await inRegistry(root, (registry) => registry.apply(account, { _tag: "SignedOutSeen", connection: 1 }))),
      checkpoint: async (_: ConnectEngine, account: string, root: string) => void (await inRegistry(root, (registry) => registry.apply(account, { _tag: "CheckpointSeen", connection: 1 }))),
      disconnected: async (engine: ConnectEngine, account: string) => void (await callAction(engine.target, "account disconnect", { account })),
    };
    const seen: Record<string, unknown> = {};
    for (const [state, reach] of Object.entries(states)) {
      const { root, engine, account, registry, start } = await connectedDevice(`state-${state}`);
      await engine.stop();
      if (state === "signedOut" || state === "checkpoint") await reach(engine, account, root);
      const running = await start();
      if (state !== "signedOut" && state !== "checkpoint") await reach(running, account, root);
      registry.publish([next]);
      const kept = await running.versions();
      await callAction(running.target, "account disconnect", { account });
      const left = await running.versions();
      await callAction(running.target, "account delete-data", { account, classes: ["mirror", "browser"] });
      await until(async () => JSON.stringify(await running.versions()).includes("1.0.1"));
      seen[state] = { kept, left, deleted: await running.versions() };
      await running.stop();
    }
    expect(seen).toEqual(Object.fromEntries(Object.keys(states).map((state) => [state, { kept: [["1.0.0", true]], left: [["1.0.0", true]], deleted: [["1.0.1", false]] }])));
  }, 120_000);

  test("goes on without a sign-in when the new request reads the id at another place and lists the old one, a later repair is the same person, and a step back to the old request is applied", async () => {
    const { engine, account, browser, registry } = await connectedDevice("same-id");
    registry.publish([entryOf("1.0.1", otherRequest, [d0])]);
    const versions = await engine.versions();
    const answer = await engine.call(account);
    const repaired = await engine.ends(await engine.start({ account }));
    browser.script.report = { _tag: "Subject", subject: "somebody else" };
    const other = await engine.start({ account });
    await engine.waits(other);
    browser.closes();
    const mismatch = await engine.ends(other);
    browser.script.report = undefined;
    const again = await engine.start({ account });
    await engine.waits(again);
    browser.signsIn("ann");
    browser.closes();
    await engine.ends(again);
    registry.publish([entryOf("1.0.2")]);
    expect({ versions, answer, repaired, mismatch, back: await engine.versions(), after: await engine.call(account), accounts: (await engine.list()).accounts.length }).toEqual({
      versions: [["1.0.1", false]],
      answer: { id: "ann" },
      repaired: expect.objectContaining({ state: "connected", account }),
      mismatch: { error: "AccountIdentityMismatch" },
      back: [["1.0.2", false]],
      after: { id: "ann" },
      accounts: 1,
    });
  });

  test("loses the marks and the counted 401 that the replaced recipe left, and keeps a pause and a disconnection", async () => {
    const corrected = entryOf("1.0.1", { "auth.checkpoint": [{ location: "/checkpoint" }] });
    const seen: Record<string, unknown> = {};
    const events = {
      signedOut: { _tag: "SignedOutSeen", connection: 1 },
      checkpoint: { _tag: "CheckpointSeen", connection: 1 },
      counted: { _tag: "UnauthorizedSeen", connection: 1, at: 1 },
      paused: { _tag: "Pause" },
      disconnected: { _tag: "Disconnect" },
    } as const;
    for (const [name, event] of Object.entries(events)) {
      const { root, engine, account, registry, start } = await connectedDevice(`marks-${name}`);
      await engine.stop();
      await inRegistry(root, (held) => held.apply(account, event));
      registry.publish([corrected]);
      const running = await start();
      await running.versions();
      const state = (await running.list()).accounts[0]?.state;
      await running.stop();
      const held = (await inRegistry(root, ({ known }) => known)).find((row) => row.account === account)?.held;
      seen[name] = [state, held !== undefined && "unauthorizedAt" in held ? held.unauthorizedAt : undefined];
    }
    expect(seen).toEqual({ signedOut: ["active", undefined], checkpoint: ["active", undefined], counted: ["active", undefined], paused: ["paused", undefined], disconnected: ["disconnected", undefined] });
  }, 60_000);

  test.each(["ownmcp_client_grant", "ownmcp_attempt_show"])("keeps its recipe when the registry offers one with the tool %s, and the action of OwnMCP with that name still answers", async (name) => {
    const { root, engine: first, account, registry, start } = await connectedDevice(name.replaceAll("_", "-"));
    await first.stop();
    grantedIn(root, { [account]: "readWrite" });
    const engine = await start();
    const { outcome } = await assistantAt(engine.target);
    await outcome("send_message", { account, conversation: "c-1", text: "hello", intentId: "i-1" });
    registry.publish([entryOf("1.0.1", { [`tools.${name}`]: { ...fixtureRecipe.document.tools["whoami"], description: "Reads the account." } })]);
    const versions = await engine.versions();
    const shown = await outcome("ownmcp_attempt_show", { tool: "send_message", account, intentId: "i-1" });
    expect({ versions, shown, saved: await savedNewTools(engine.target, "off"), answer: await engine.call(account) }).toEqual({
      versions: [["1.0.0", true]],
      shown: expect.objectContaining({ state: "committed" }),
      saved: "off",
      answer: { id: "ann" },
    });
  }, 30_000);

  test("switches a withdrawn recipe off at once although the disk refuses the change, and stores it once the disk takes it", async () => {
    const { root, engine, account, registry } = await connectedDevice("refused");
    const file = recipeFileIn(root);
    const before = readFileSync(file, "utf8");
    mkdirSync(path.join(`${file}.partial`, "inner"), { recursive: true });
    registry.publish([entryOf("1.0.0")], [withdrawal("1.0.0")]);
    const { failure } = await engine.refresh();
    const off = await engine.call(account);
    const kept = readFileSync(file, "utf8") === before;
    rmSync(`${file}.partial`, { recursive: true });
    await engine.refresh();
    expect({ failure, off, kept, stored: await until(async () => readFileSync(file, "utf8").includes('"withdrawn":true')) }).toEqual({ failure: "storage", off: "RecipeRemoved", kept: true, stored: true });
  }, 30_000);

  test("keeps a withdrawn recipe off while neither its withdrawal nor a change of the account can be stored", async () => {
    const { root, engine, account, registry, requests, start } = await connectedDevice("nothing-stored");
    await engine.stop();
    await inRegistry(root, (held) => held.apply(account, { _tag: "UnauthorizedSeen", connection: 1, at: 1 }));
    const running = await start();
    await running.refresh();
    mkdirSync(path.join(`${recipeFileIn(root)}.partial`, "inner"), { recursive: true });
    const accounts = new Database(registryFile(root));
    accounts.run("CREATE TRIGGER refused BEFORE UPDATE ON account BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END");
    accounts.close();
    const before = requests();
    registry.publish([], [withdrawal("1.0.0")]);
    await running.refresh();
    expect({ answers: [await running.call(account), await running.call(account)], requests: requests() - before }).toEqual({ answers: ["RecipeRemoved", "RecipeRemoved"], requests: 0 });
  }, 30_000);

  test("stores a recipe as withdrawn when the newer list arrives between its decision and its write, so that it stays off after a restart without a network", async () => {
    const { root, engine, account, registry, start } = await connectedDevice("late-write");
    const file = recipeFileIn(root);
    await engine.stop();
    rmSync(file);
    const deciding = gate();
    const follow: RecipeFollower = (changes) =>
      Effect.flatMap(FenceStore, (fence) => Effect.provideService(followRegistry(changes), FenceStore, { ...fence, use: (work) => Effect.andThen(deciding.wait, fence.use(work)) }));
    const holdsRecipe = () => existsSync(file) && readFileSync(file, "utf8").includes('"held"');
    const running = await start({ follow });
    await deciding.reached;
    registry.publish([], [withdrawal("1.0.0")]);
    await running.refresh();
    const early = holdsRecipe();
    deciding.open();
    const stored = await until(async () => holdsRecipe());
    await running.stop();
    const alone = await start({ shell: absentShell });
    expect({ early, stored, answer: await alone.call(account) }).toEqual({ early: false, stored: true, answer: "RecipeRemoved" });
  }, 30_000);

  test.each([
    ["a refresh interrupts the write after the new file took its place", async (paused: Promise<void>) => paused, "RecipeRemoved"],
    ["the write fails after the new file took its place", async () => Promise.reject(new Error("The disk is gone.")), { id: "ann" }],
  ] as const)("runs no withdrawn recipe after a restart without a network when %s", async (_, ends, kept) => {
    const { root, engine, account, registry, start } = await connectedDevice("cut-write");
    const { rename } = promises;
    const placed = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const slow = spyOn(promises, "rename").mockImplementationOnce(async (from, to) => {
      await rename(from, to);
      placed.resolve();
      await ends(paused.promise);
    });
    try {
      registry.publish([entryOf("1.0.1", moreTools)]);
      const first = engine.refresh();
      await placed.promise;
      registry.publish([], [withdrawal("1.0.1")]);
      await Promise.all([first, engine.refresh()]);
    } finally {
      paused.resolve();
      slow.mockRestore();
    }
    await engine.refresh();
    const sites = () => JSON.parse(readFileSync(recipeFileIn(root), "utf8")).sites.map((site: { readonly held: { readonly withdrawn: boolean; readonly entry: { readonly version: string } } }) => [site.held.entry.version, site.held.withdrawn]);
    await until(async () => JSON.stringify(sites()) !== '[["1.0.1",false]]');
    await engine.stop();
    const alone = await start({ shell: absentShell });
    expect({ removed: JSON.stringify(await alone.call(account, "who_else")).includes("ann"), kept: await alone.call(account) }).toEqual({ removed: false, kept });
  }, 60_000);

  test("keeps the version on disk when the next one is withdrawn while it waits for an earlier write", async () => {
    const { root, engine, registry } = await connectedDevice("withdrawn-while-waiting");
    const { rename } = promises;
    const placing = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const slow = spyOn(promises, "rename").mockImplementationOnce(async (from, to) => {
      placing.resolve();
      await paused.promise;
      await rename(from, to);
    });
    const other = entryNamed("other-site");
    const sites = () => JSON.parse(readFileSync(recipeFileIn(root), "utf8")).sites.map(({ id, held }: { readonly id: string; readonly held: { readonly entry: { readonly version: string } } }) => [id, held.entry.version]);
    try {
      registry.publish([entryOf("1.0.0"), other]);
      const first = engine.refresh();
      await placing.promise;
      registry.publish([entryOf("1.0.1", moreTools), other]);
      await Promise.all([first, engine.refresh()]);
      registry.publish([other], [withdrawal("1.0.1")]);
      await engine.refresh();
    } finally {
      paused.resolve();
      slow.mockRestore();
    }
    await engine.refresh();
    expect(sites().toSorted()).toEqual([[integration, "1.0.0"], ["other-site", "1.0.0"]].toSorted());
  }, 60_000);

  test("stores a withdrawal while a call that began before it still runs", async () => {
    const { root, engine, account, registry, start } = await connectedDevice("stored-beside");
    await engine.stop();
    const calls = gate();
    const running = await start({ follow: (changes) => followRegistry({ ...changes, withdraw: (recipes) => Effect.andThen(changes.withdraw(recipes), calls.wait) }) });
    await running.refresh();
    registry.publish([], [withdrawal("1.0.0")]);
    const refreshed = running.refresh();
    await calls.reached;
    const off = await running.call(account);
    const stored = await until(async () => readFileSync(recipeFileIn(root), "utf8").includes('"withdrawn":true'));
    calls.open();
    await refreshed;
    expect({ off, stored }).toEqual({ off: "RecipeRemoved", stored: true });
  }, 30_000);

  test("shows the new version in the status as soon as the deletion of the account lets it in, without another refresh", async () => {
    const { engine, account, registry } = await connectedDevice("status-between");
    registry.publish([entryOf("1.0.1", otherRequest)]);
    const shown = async () => (await engine.status())?.integrations.map(({ version, needsNewerApp }) => [version, needsNewerApp]);
    await engine.refresh();
    const before = await shown();
    await callAction(engine.target, "account disconnect", { account });
    await callAction(engine.target, "account delete-data", { account, classes: ["mirror", "browser"] });
    expect({ before, after: await until(async () => JSON.stringify(await shown()) === '[["1.0.1",false]]') }).toEqual({ before: [["1.0.0", true]], after: true });
  }, 30_000);

  test("with a stored recipe that this app cannot load says so at Connect, a repair, a call and the limits, and gets the next one without the mark of the former", async () => {
    const { root, engine, account, registry, start } = await connectedDevice("unread-copy");
    await engine.stop();
    const file = recipeFileIn(root);
    const copy = JSON.parse(readFileSync(file, "utf8"));
    copy.sites[0].held.entry.recipe = "{}";
    writeFileSync(file, JSON.stringify(copy));
    await inRegistry(root, (held) => held.apply(account, { _tag: "CheckpointSeen", connection: 1 }));
    const alone = await start({ shell: absentShell });
    const answers = [await alone.send({ integration }), await alone.send({ account })];
    const others = [await alone.call(account), await answerOf(actionOver(alone.target, "limit show", { account }))];
    await alone.stop();
    registry.publish([entryOf("1.0.1")]);
    const again = await start();
    const outdated = { error: "IntegrationUnavailable", reason: "app_outdated" };
    expect({ answers, others, versions: await again.versions(), state: (await again.list()).accounts[0]?.state }).toEqual({ answers: [outdated, outdated], others: ["IntegrationUnavailable", "IntegrationUnavailable"], versions: [["1.0.1", false]], state: "active" });
  }, 30_000);

  test("whose recipe file is gone says at a repair, a call and the limits why the integration is not there, and the repair works once it is", async () => {
    const { root, engine, account, start } = await connectedDevice("lost-file");
    await engine.stop();
    rmSync(recipeFileIn(root));
    const registry = standInRegistry(scratch("registry-lost-file"));
    const again = await start({ shell: registry.shell });
    const offline = await refusals(again, account);
    registry.publish([{ ...entryOf("1.0.0"), recipe: "{}" }]);
    const outdated = await refusals(again, account);
    registry.publish([entryOf("1.0.0")]);
    expect({ offline, outdated, ended: await again.ends(await again.start({ account })) }).toEqual({ offline: ["not_loaded"], outdated: ["app_outdated"], ended: expect.objectContaining({ state: "connected", account }) });
  }, 30_000);

  test("with a locked keyring reports no failed check, and gets the new version after the unlock without another check or a restart", async () => {
    const { root, engine, account, registry, start } = await connectedDevice("locked");
    await engine.stop();
    const { fixture, unlock } = lockedKeyring(root);
    const time = heldClock();
    const again = await start({ fixture, clock: time.clock });
    registry.publish([entryOf("1.0.1", moreTools)]);
    const { failure, integrations } = await again.refresh();
    const locked = { failure, shown: (await again.status())?.failure, version: integrations[0]?.version };
    unlock();
    await time.pass(30);
    const settled = await until(async () => (await again.status())?.integrations[0]?.version === "1.0.1");
    expect({ locked, settled, answer: await again.call(account) }).toEqual({ locked: { failure: undefined, shown: undefined, version: "1.0.0" }, settled: true, answer: { id: "ann" } });
  }, 60_000);

  test("whose recipe file is gone says at a repair, a call and the limits that the keyring is locked, and the repair works right after the unlock", async () => {
    const { root, engine, account, start } = await connectedDevice("locked-lost");
    await engine.stop();
    rmSync(recipeFileIn(root));
    const { fixture, unlock } = lockedKeyring(root);
    const again = await start({ fixture });
    const told = await refusals(again, account);
    const repair = await actionOver(again.target, "account connect", { account });
    unlock();
    expect({ told, repair: Result.isFailure(repair) ? repair.failure : "started", ended: await again.ends(await again.start({ account })) }).toEqual({
      told: ["StoreLocked"],
      repair: expect.objectContaining({ _tag: "StoreLocked", keyringLocked: true }),
      ended: expect.objectContaining({ state: "connected", account }),
    });
  }, 60_000);

  test("gets the same status for an assistant as a device without an account, also when the new version does not fit its sign-in", async () => {
    const used = await connectedDevice("status-used");
    const unused = deviceOf("status-unused");
    const toldBy = async (engine: Awaited<ReturnType<typeof used.start>>, { publish }: typeof used.registry) => {
      await engine.refresh();
      publish([entryOf("1.0.1", otherRequest)]);
      return { owner: await engine.versions(), assistant: await (await assistantAt(engine.target)).outcome("ownmcp_status_show", {}) };
    };
    unused.registry.publish([entryOf("1.0.0")]);
    expect([await toldBy(used.engine, used.registry), await toldBy(await unused.start(), unused.registry)]).toEqual([
      { owner: [["1.0.0", true]], assistant: { version } },
      { owner: [["1.0.1", false]], assistant: { version } },
    ]);
  }, 30_000);

  test("runs no new recipe that the disk refuses, and runs it once the disk takes it", async () => {
    const { root, engine, registry } = await connectedDevice("not-stored");
    const file = recipeFileIn(root);
    mkdirSync(path.join(`${file}.partial`, "inner"), { recursive: true });
    registry.publish([entryOf("1.0.1", moreTools)]);
    const during = await engine.versions();
    rmSync(`${file}.partial`, { recursive: true });
    expect([during, await engine.versions()]).toEqual([[["1.0.0", false]], [["1.0.1", false]]]);
  }, 30_000);

  test("takes a sign-in while the disk refuses its new recipe", async () => {
    const { root, engine, account, registry } = await connectedDevice("refused-sign-in");
    mkdirSync(path.join(`${recipeFileIn(root)}.partial`, "inner"), { recursive: true });
    registry.publish([entryOf("1.0.1", moreTools)]);
    const versions = await engine.versions();
    expect({ versions, ended: await engine.ends(await engine.start({ account })) }).toEqual({ versions: [["1.0.0", false]], ended: expect.objectContaining({ state: "connected", account }) });
  }, 30_000);

  test("knows after a restart the tool of a withdrawn version, which stays off for an assistant that had new tools off, while a person can call it and a tool that is new to the device is on", async () => {
    const device = await connectedDevice("tool-names");
    const { root, account, registry, start } = device;
    await device.engine.stop();
    grantedIn(root, { [account]: "readWrite" });
    const engine = await start();
    await savedNewTools(engine.target, "off");
    registry.publish([entryOf("1.0.1", moreTools)]);
    const first = await engine.versions();
    registry.publish([entryOf("1.0.2")], [withdrawal("1.0.1")]);
    const second = await engine.versions();
    await engine.stop();
    const again = await start();
    await savedNewTools(again.target, "level");
    registry.publish([entryOf("1.0.3", { ...moreTools, "tools.who_then": { ...fixtureRecipe.document.tools["whoami"], description: "Reads the account later." } })], [withdrawal("1.0.1")]);
    const third = await again.versions();
    const { listed } = await assistantAt(again.target);
    const isNewOn = await until(async () => (await listed()).includes("who_then"));
    expect({ versions: [first, second, third].flat(), isNewOn, isFormerOn: (await listed()).includes("who_else"), owner: await again.call(account, "who_else") }).toEqual({
      versions: [["1.0.1", false], ["1.0.2", false], ["1.0.3", false]],
      isNewOn: true,
      isFormerOn: false,
      owner: { id: "ann" },
    });
  }, 30_000);

  test("starts without integrations and loads them again when their file is damaged, and the account stays", async () => {
    const { root, engine, account, start } = await connectedDevice("damaged-copy");
    await engine.stop();
    writeFileSync(recipeFileIn(root), "{");
    const again = await start();
    await again.refresh();
    expect(await again.call(account)).toEqual({ id: "ann" });
  });
});

describe("with updates off", () => {
  const sixHours = 6 * 60 * 60;
  const second = { ...entryOf("1.0.0", { id: "second-site" }), id: "second-site" };
  const decodeList = Schema.decodeUnknownSync(Schema.toType(IntegrationList));

  const seenIn = async ({ target, status }: { readonly target: ConnectEngine["target"]; readonly status: () => Promise<RegistryShown | undefined> }) => {
    const { integrations } = decodeList(await callAction(target, "integration list", {}));
    return ((await status())?.integrations ?? []).map(({ integration: id, version }) => [version, integrations.find((site) => site.integration === id)?.newerVersion]);
  };

  const offDevice = async (label: string) => {
    const device = await connectedDevice(label);
    await callAction(device.engine.target, "settings set", { updates: false });
    await device.engine.stop();
    return device;
  };

  const waitsFor = async (engine: Parameters<typeof seenIn>[0], seen: ReadonlyArray<ReadonlyArray<string | undefined>>) => until(async () => Bun.deepEquals(await seenIn(engine), seen));

  const waiting = [["1.0.0", "1.0.1"]];

  const replaced = [["1.0.1", undefined]];

  test("an integration that works stays at its version and the list names the newer one, until integration refresh installs it, also without a network", async () => {
    const { account, registry, start } = await offDevice("off-waits");
    registry.publish([entryOf("1.0.1", moreTools)]);
    const offline = Effect.map(registry.shell.registry, (state) => ({ ...state, failure: "offline" as const }));
    const engine = await start({ shell: { ...registry.shell, refreshRegistry: offline } });
    const waited = await waitsFor(engine, waiting);
    const assistant = await (await assistantAt(engine.target)).outcome("ownmcp_integration_list", {});
    const before = await engine.call(account, "who_else");
    const { failure } = await engine.refresh();
    expect({ waited, assistant, before, failure, seen: await seenIn(engine), after: await engine.call(account, "who_else") }).toEqual({
      waited: true,
      assistant: { integrations: [{ integration, label: "Fixture site", logo: entryOf("1.0.0").logo, auth: "browserSession" }] },
      before: "GrantDenied",
      failure: "offline",
      seen: replaced,
      after: { id: "ann" },
    });
  }, 30_000);

  test("turning it on installs what waits without another check", async () => {
    const { registry, start } = await offDevice("off-on");
    registry.publish([entryOf("1.0.1")]);
    const engine = await start();
    const waited = await waitsFor(engine, waiting);
    const asked = registry.asked();
    await callAction(engine.target, "settings set", { updates: true });
    expect({ waited, installed: await waitsFor(engine, replaced), checks: registry.asked() - asked }).toEqual({ waited: true, installed: true, checks: 0 });
  }, 30_000);

  test("the check every 6 hours still replaces a withdrawn version", async () => {
    const { account, registry, start } = await offDevice("off-withdrawn");
    const time = heldClock();
    const engine = await start({ clock: time.clock });
    await until(async () => (await engine.status())?.checkedAt !== undefined);
    registry.publish([entryOf("1.0.1")], [withdrawal("1.0.0")]);
    await time.pass(sixHours);
    expect({ installed: await waitsFor(engine, replaced), answer: await engine.call(account) }).toEqual({ installed: true, answer: { id: "ann" } });
  }, 30_000);

  test("an installed version that this OwnMCP cannot run is replaced", async () => {
    const { root, account, registry, start } = await offDevice("off-unread");
    const file = recipeFileIn(root);
    const copy = JSON.parse(readFileSync(file, "utf8"));
    copy.sites[0].held.entry.recipe = "{}";
    writeFileSync(file, JSON.stringify(copy));
    registry.publish([entryOf("1.0.1")]);
    const engine = await start();
    expect({ installed: await waitsFor(engine, replaced), answer: await engine.call(account) }).toEqual({ installed: true, answer: { id: "ann" } });
  }, 30_000);

  test("connecting another integration installs that one alone", async () => {
    const { registry, start } = await offDevice("off-connect");
    const engine = await start();
    await until(async () => (await engine.status())?.checkedAt !== undefined);
    registry.publish([entryOf("1.0.1"), second]);
    const connect = await engine.send({ integration: second.id });
    expect({ connect, seen: await seenIn(engine) }).toEqual({ connect: expect.objectContaining({ attempt: expect.any(String) }), seen: [...waiting, ["1.0.0", undefined]] });
  }, 30_000);

  test("turned off while a check still loads, it holds for what that check brings", async () => {
    const { engine: first, registry, start } = await connectedDevice("off-during");
    await first.stop();
    const loading = gate();
    registry.publish([entryOf("1.0.1")]);
    const engine = await start({ shell: { ...registry.shell, refreshRegistry: Effect.andThen(loading.wait, registry.shell.refreshRegistry) } });
    await loading.reached;
    await callAction(engine.target, "settings set", { updates: false });
    loading.open();
    expect(await waitsFor(engine, waiting)).toBe(true);
  }, 30_000);

  test.each([
    ["fails", Effect.fail({ _tag: "OutcomeUnknown" } as const)],
    ["never answers", Effect.never],
  ])("a setting whose read %s holds too, while a withdrawn version still stops and integration refresh still installs", async (_, updates) => {
    const { engine: first, account, registry, start } = await connectedDevice("off-unknown");
    await first.stop();
    const shell = { ...registry.shell, updates };
    registry.publish([entryOf("1.0.1")]);
    const engine = await start({ shell });
    const waited = await waitsFor(engine, waiting);
    await engine.refresh();
    const installed = await seenIn(engine);
    await engine.stop();
    registry.publish([], [withdrawal("1.0.1")]);
    const again = await start({ shell });
    expect({ waited, installed, stopped: await until(async () => (await again.call(account)) === "RecipeRemoved") }).toEqual({ waited: true, installed: replaced, stopped: true });
  }, 30_000);

  test("integration refresh installs the version it finds and none that comes later", async () => {
    const { registry, start } = await offDevice("off-once");
    const time = heldClock();
    registry.publish([entryOf("1.0.1")]);
    const engine = await start({ clock: time.clock });
    await waitsFor(engine, waiting);
    await engine.refresh();
    const installed = await seenIn(engine);
    registry.publish([entryOf("1.0.2")]);
    await time.pass(sixHours);
    expect({ installed, later: await waitsFor(engine, [["1.0.1", "1.0.2"]]) }).toEqual({ installed: replaced, later: true });
  }, 30_000);

  test("integration refresh installs no other recipe that comes later under the version it found", async () => {
    const { root, registry, start } = await offDevice("off-bytes");
    const time = heldClock();
    registry.publish([entryOf("1.0.1")]);
    const engine = await start({ clock: time.clock });
    await waitsFor(engine, waiting);
    mkdirSync(path.join(`${recipeFileIn(root)}.partial`, "inner"), { recursive: true });
    const { failure } = await engine.refresh();
    registry.publish([entryOf("1.0.1", moreTools)]);
    const asked = registry.asked();
    await time.pass(sixHours);
    await until(async () => registry.asked() > asked);
    rmSync(`${recipeFileIn(root)}.partial`, { recursive: true });
    await time.pass(30);
    const waited = await waitsFor(engine, waiting);
    await engine.refresh();
    expect({ failure, waited, installed: await seenIn(engine) }).toEqual({ failure: "storage", waited: true, installed: replaced });
  }, 30_000);

  test("a withdrawal that the app finds by itself while a read is out ends that read without its answer", async () => {
    const { account, browser, registry, start } = await offDevice("off-delivery");
    const time = heldClock();
    const engine = await start({ clock: time.clock });
    await engine.refresh();
    await time.pass(sixHours - 1);
    const held = gate();
    browser.script.reading = held;
    const reading = engine.call(account);
    await held.reached;
    registry.publish([], [withdrawal("1.0.0")]);
    await time.pass(1);
    const off = await until(async () => (await engine.status())?.integrations[0]?.switchedOff === true);
    held.open();
    expect({ off, answer: await reading }).toEqual({ off: true, answer: "RecipeRemoved" });
  }, 30_000);

  test("the list no longer names a version that waited once the registry withdraws it", async () => {
    const { registry, start } = await offDevice("off-gone");
    const time = heldClock();
    registry.publish([entryOf("1.0.1")]);
    const engine = await start({ clock: time.clock });
    const waited = await waitsFor(engine, waiting);
    registry.publish([entryOf("1.0.1")], [withdrawal("1.0.1")]);
    await time.pass(sixHours);
    expect({ waited, gone: await waitsFor(engine, [["1.0.0", undefined]]) }).toEqual({ waited: true, gone: true });
  }, 30_000);

  test("the list names a version that waited as one for a newer app as soon as an account signs in that it does not fit", async () => {
    const { browser, registry, start } = deviceOf("off-sign-in");
    registry.publish([entryOf("1.0.0")]);
    const first = await start();
    await first.refresh();
    await callAction(first.target, "settings set", { updates: false });
    await first.stop();
    registry.publish([entryOf("1.0.1", otherRequest)]);
    const engine = await start();
    const waited = await waitsFor(engine, waiting);
    await connectedAs(engine, browser, "ann");
    const told = await until(async () => (await engine.status())?.integrations[0]?.needsNewerApp === true);
    expect({ waited, told, seen: await seenIn(engine) }).toEqual({ waited: true, told: true, seen: [["1.0.0", undefined]] });
  }, 30_000);

  test("integration refresh on a full disk installs once the disk takes it, without another press", async () => {
    const { root, registry, start } = await offDevice("off-full");
    const time = heldClock();
    registry.publish([entryOf("1.0.1")]);
    const engine = await start({ clock: time.clock });
    await waitsFor(engine, waiting);
    mkdirSync(path.join(`${recipeFileIn(root)}.partial`, "inner"), { recursive: true });
    const { failure } = await engine.refresh();
    rmSync(`${recipeFileIn(root)}.partial`, { recursive: true });
    await time.pass(30);
    expect({ failure, installed: await waitsFor(engine, replaced) }).toEqual({ failure: "storage", installed: true });
  }, 30_000);
});

describe("a sign-in that runs", () => {
  test("under a withdrawn recipe ends, and the repaired one with another request takes its place at once", async () => {
    const { browser, registry, start } = deviceOf("sign-in");
    registry.publish([entryOf("1.0.0")]);
    const engine = await start();
    await engine.refresh();
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    registry.publish([entryOf("1.0.1", otherRequest)], [withdrawal("1.0.0")]);
    const versions = await engine.versions();
    const ended = await engine.ends(attempt);
    const settled = await engine.versions();
    expect({ ended, versions: settled, soon: versions.length, open: browser.openWindows(), account: typeof (await connectedAs(engine, browser, "ann")) }).toEqual({ ended: { error: "RecipeRemoved" }, versions: [["1.0.1", false]], soon: 1, open: 0, account: "string" });
  });

  test("under a replaced recipe is judged by it, and the new one takes its place after its end", async () => {
    const { browser, registry, start } = deviceOf("sign-in-replaced");
    registry.publish([entryOf("1.0.0")]);
    const engine = await start();
    await engine.refresh();
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    registry.publish([entryOf("1.0.1", moreTools)]);
    const during = await engine.versions();
    browser.signsIn("ann");
    browser.closes();
    const ended = await engine.ends(attempt);
    expect({ during, ended: "state" in ended && ended.state, after: await until(async () => JSON.stringify(await engine.versions()) === '[["1.0.1",false]]') }).toEqual({ during: [["1.0.0", false]], ended: "connected", after: true });
  }, 60_000);
});

test("a repair that runs under a wrong marker ends on it, then the corrected recipe takes its place without the mark, and the next call works", async () => {
  const { browser, registry, start } = deviceWith("wrong-marker", 1, (root) => probedBrowser(root, fixtureRecipe));
  registry.publish([entryOf("1.0.0")]);
  const engine = await start();
  const account = await connectedAs(engine, browser.scripted, "ann");
  const state = async () => (await engine.list()).accounts[0]?.state;
  registry.publish([entryOf("1.0.1", { "auth.checkpoint": [{ selector: "#/account/name" }] })]);
  await engine.refresh();
  const marked = [await engine.call(account), await state()];
  const attempt = await engine.start({ account });
  await engine.waits(attempt);
  registry.publish([entryOf("1.0.2")]);
  const during = await engine.versions();
  browser.scripted.closes();
  const ended = await engine.ends(attempt);
  const corrected = await until(async () => JSON.stringify(await engine.versions()) === '[["1.0.2",false]]');
  expect({ marked, during, ended, corrected, state: await state(), answer: await engine.call(account) }).toEqual({
    marked: ["AccountCheckpoint", "checkpoint"],
    during: [["1.0.1", false]],
    ended: { error: "AccountCheckpoint" },
    corrected: true,
    state: "active",
    answer: { id: "ann" },
  });
}, 60_000);

describe("a registry of a new line", () => {
  const foreign = async (label: string) => {
    const device = await connectedDevice(label, entryOf("999.0.0", moreTools));
    await device.engine.stop();
    return { ...device, second: standInRegistry(path.join(scratch(`${label}-line-2`), "2"), 2) };
  };

  test("replaces what line 1 left on the device by its own lower version, and answers nothing before that, also without a network", async () => {
    const { account, start, requests, second } = await foreign("line-apply");
    const before = requests();
    const alone = await start({ shell: absentShell, line: 2 });
    const off = [await alone.call(account), requests() - before];
    await alone.stop();
    second.publish([entryOf("1.0.4")]);
    const engine = await start({ shell: second.shell, line: 2 });
    expect({ off, versions: await engine.versions(), answer: await engine.call(account) }).toEqual({ off: ["RecipeRemoved", 0], versions: [["1.0.4", false]], answer: { id: "ann" } });
  });

  test("keeps a recipe of line 1 off, also after a restart, when its first file has no entry for the site or one that fails the sign-in check", async () => {
    for (const [label, entries, answer] of [["none", [], "RecipeRemoved"], ["other", [entryOf("1.0.4", otherRequest)], "IntegrationUnavailable"]] as const) {
      const { account, start, requests, second } = await foreign(`line-${label}`);
      second.publish(entries);
      const before = requests();
      const engine = await start({ shell: second.shell, line: 2 });
      await engine.refresh();
      const first = await engine.call(account);
      await engine.stop();
      const again = await start({ shell: absentShell, line: 2 });
      expect([label, first, await again.call(account), requests() - before]).toEqual([label, answer, "RecipeRemoved", 0]);
    }
  });

  test("stays on the device when an app of line 1 starts, whose files change nothing and whose field line counts for nothing", async () => {
    const { account, start, second, registry } = await foreign("line-back");
    second.publish([entryOf("1.0.4")]);
    const engine = await start({ shell: second.shell, line: 2 });
    await engine.refresh();
    await engine.stop();
    registry.publish([entryOf("999.0.0", moreTools)], [], { line: 2 });
    const older = await start();
    const { failure, integrations } = await older.refresh();
    expect({ failure, integrations: integrations.map(({ version, needsNewerApp }) => [version, needsNewerApp]), answer: await older.call(account) }).toEqual({ failure: "newerRegistry", integrations: [["1.0.4", true]], answer: { id: "ann" } });
  });

  test("a file of line 1 that names line 2 itself is read as one of line 1", async () => {
    const { engine, registry } = await connectedDevice("line-named", entryOf("1.0.4"));
    registry.publish([entryOf("1.0.3")], [], { line: 2 });
    expect(await engine.versions()).toEqual([["1.0.4", false]]);
  });
});

test("a write that waits for a read of its own while its recipe is withdrawn sends nothing, and a repeat under the repaired recipe is sent once", async () => {
  const { engine, account, browser, registry } = await connectedDevice("write-out");
  const held = gate();
  browser.script.reading = held;
  const sending = engine.call(account, "send_message", { conversation: "c-1", text: "hello" }, "i-1");
  await held.reached;
  registry.publish([entryOf("1.0.1", moreTools)], [withdrawal("1.0.0")]);
  await engine.refresh();
  browser.script.reading = undefined;
  held.open();
  const first = await sending;
  const again = await engine.call(account, "send_message", { conversation: "c-1", text: "hello" }, "i-1");
  expect({ first, again, sent: browser.site.mutations() }).toEqual({ first: "RecipeRemoved", again: { id: "c-1-m2" }, sent: 1 });
});
