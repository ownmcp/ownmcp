import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { accountList, integrationActions, integrationList } from "@ownmcp.dev/actions/registry";
import type { IntegrationList } from "@ownmcp.dev/contracts/grant";
import { type CompiledRecipe, validateRecipe } from "@ownmcp.dev/format/document";
import { Effect, Result, Schema } from "effect";
import type { Enrolled } from "../src/accounts.ts";
import { connectedAs, connectEngineAt, scriptedBrowser } from "./connect-engine.ts";
import { siteRecipeWith } from "./edited-recipe.ts";
import { actionOver, callAction, enrolled, enrolledOpen, enrolmentOf, entryEngine, fixtureLogo, fixtureRecipe, fixtureSite, mcpAt, openRecipe, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "./platform-engine.ts";
import { changesOf } from "./recipe-changes.ts";

const directories: Array<string> = [];

const stops: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-catalog-"));
  directories.push(directory);
  return directory;
};

test("the daemon lists its enrolled accounts and the name, logo and actions of their installed integration", async () => {
  const engine = await entryEngine(made, [enrolled("b"), enrolled("a", true)], fixtureSite());
  stops.push(engine.stop);
  const strict = { onExcessProperty: "error" } as const;
  const accounts = Schema.decodeUnknownSync(accountList.successSchema)(await callAction(engine.target, "account list", {}), strict);
  const { integration, label, logo, actions } = Schema.decodeUnknownSync(integrationActions.successSchema)(await callAction(engine.target, "integration actions", { integration: "site" }), strict);
  expect({ accounts, integration, label, logo, names: actions.map(({ name }) => name) }).toEqual({
    accounts: {
      accounts: [
        { selector: "b", label: "Fixture site 1", integration: "site", executionPlacement: "device", state: "active", integrationInstalled: true },
        { selector: "a", label: "Fixture site 2", integration: "site", executionPlacement: "device", state: "paused", integrationInstalled: true },
      ],
    },
    integration: "site",
    label: "Fixture site",
    logo: fixtureLogo,
    names: Object.keys(fixtureRecipe.document.tools).toSorted(),
  });
});

const openSource = readFileSync(path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "open", "recipe.json"), "utf8");

const siteNamed = (id: string, name: string, tool: string) => {
  const source = JSON.parse(openSource);
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify({ ...source, id, name, tools: { [tool]: source.tools.list_stations } }))));
};

type Site = IntegrationList["integrations"][number];

const shownAs = (integration: string, label: string, auth: Site["auth"] = "anonymous"): Site => ({ integration, label, logo: fixtureLogo, auth, accounts: "one" });

const daemonWith = async (recipes: ReadonlyMap<string, CompiledRecipe>, accounts: ReadonlyArray<Enrolled> = []) => {
  const root = made();
  await seedAccounts(root);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: false }, { id: "work", desktopControl: true }] }));
  const target = testEndpoint(made());
  const { lease } = scriptedLease(() => Effect.die(new Error("No browser starts here.")));
  const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(sourceWith(accounts), lease, recipes));
  stops.push(daemon.stop);
  await daemon.announced;
  return { target, listed: async () => Schema.decodeUnknownSync(integrationList.successSchema)(await callAction(target, "integration list", {}), { onExcessProperty: "error" }) };
};

describe("integration list", () => {
  test("lists every loaded site by name, then id, whatever the order of loading, and whether or not it has an account", async () => {
    const recipes = new Map([
      ["b-site", siteNamed("b-site", "Zebra", "zebra_list")],
      ["d-site", siteNamed("d-site", "Apple", "second_apple_list")],
      ["c-site", siteNamed("c-site", "Apple", "apple_list")],
    ]);
    const { listed } = await daemonWith(recipes, [{ ...enrolledOpen("a"), integration: "b-site" }]);
    expect(await listed()).toEqual({ integrations: [shownAs("c-site", "Apple"), shownAs("d-site", "Apple"), shownAs("b-site", "Zebra")] });
  });

  test("is empty for a build without a site", async () => {
    expect(await (await daemonWith(new Map())).listed()).toEqual({ integrations: [] });
  });

  const broken = siteRecipeWith({ id: "broken", name: "Broken", "operations.sendMessage.origin": "http://127.0.0.1:8788" });

  test.each<readonly [string, ReadonlyArray<Enrolled>]>([
    ["with an account", [enrolled("a"), { ...enrolled("b"), integration: "broken" }]],
    ["without one", [enrolled("a")]],
  ])("leaves out a refused site %s and a site with a tool name that another one holds, and keeps the good one", async (_, accounts) => {
    const { listed } = await daemonWith(new Map([["broken", broken], ["taking", siteNamed("taking", "Taking", "whoami")], ["site", fixtureRecipe]]), accounts);
    expect(await listed()).toEqual({ integrations: [shownAs("site", "Fixture site", "browserSession")] });
  });

  test("says of a site with a sign-in window browserSession, and of one that account connect refuses for lack of a sign-in anonymous", async () => {
    const { target, listed } = await daemonWith(new Map([["site-open", openRecipe], ["site", fixtureRecipe]]));
    const refused = await actionOver(target, "account connect", { integration: "site-open" });
    expect({ sites: (await listed()).integrations.map(({ integration, auth }) => [integration, auth]), refused: Result.isFailure(refused) && refused.failure }).toEqual({
      sites: [["site", "browserSession"], ["site-open", "anonymous"]],
      refused: { _tag: "InputInvalid", details: [{ origin: "core", text: "This site needs no sign-in." }], paths: ["/integration"] },
    });
  });

  test("shows a site that is added or replaced in the running engine in the next answer", async () => {
    const recipes = new Map([["site", fixtureRecipe]]);
    const { listed } = await daemonWith(recipes);
    const before = await listed();
    recipes.set("site-open", openRecipe);
    const added = await listed();
    recipes.set("site-open", siteNamed("site-open", "Another name", "list_stations"));
    expect([before, added, await listed()]).toEqual([
      { integrations: [shownAs("site", "Fixture site", "browserSession")] },
      { integrations: [shownAs("site", "Fixture site", "browserSession"), shownAs("site-open", "Fixture site open")] },
      { integrations: [shownAs("site-open", "Another name"), shownAs("site", "Fixture site", "browserSession")] },
    ]);
  });

  const assistantOf = async (target: Parameters<typeof mcpAt>[0], profile: string) => {
    const client = await mcpAt(target, profile);
    stops.unshift(async () => client.close());
    const named = (await client.listed()).filter((name) => name.includes("integration"));
    const { error, result } = await client.called("ownmcp_integration_list", {});
    return { named, code: error?.code, reply: result?.["structuredContent"] };
  };

  test("is no tool of an assistant without desktop control, and a call by name is refused", async () => {
    const { target } = await daemonWith(new Map([["site", fixtureRecipe]]), [enrolled("a")]);
    expect(await assistantOf(target, "default")).toEqual({ named: [], code: -32602, reply: undefined });
  });

  test("gives an assistant with desktop control the same sites on a device without an account, with a connected one and with a disconnected one", async () => {
    const recipes = new Map([["taking", siteNamed("taking", "Taking", "whoami")], ["site", fixtureRecipe]]);
    const root = made();
    const browser = scriptedBrowser(root);
    writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "work", desktopControl: true }] }));
    const engine = await connectEngineAt(root, browser, { recipes });
    stops.push(engine.stop);
    const none = await assistantOf(engine.target, "work");
    const account = await connectedAs(engine, browser, "ann");
    await callAction(engine.target, "tool call", { tool: "whoami", account, input: {} });
    const connected = await assistantOf(engine.target, "work");
    await callAction(engine.target, "account disconnect", { account });
    const disconnected = await assistantOf(engine.target, "work");
    const sites = { named: ["ownmcp_integration_list"], code: undefined, reply: { integrations: [shownAs("site", "Fixture site", "browserSession"), shownAs("taking", "Taking")] } };
    expect({ none, connected, disconnected }).toEqual({ none: sites, connected: sites, disconnected: sites });
  });

  test("gives such an assistant the same sites with and without an account when the recipe of a site is replaced and when it is withdrawn", async () => {
    const renamed = siteRecipeWith({ name: "Renamed site" });
    const seenOn = async (connects: boolean) => {
      const { follow, replace, withdraw } = changesOf();
      const root = made();
      const browser = scriptedBrowser(root);
      writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "work", desktopControl: true }] }));
      const engine = await connectEngineAt(root, browser, { follow, recipes: new Map([["taking", siteNamed("taking", "Taking", "whoami")], ["site", fixtureRecipe]]) });
      stops.push(engine.stop);
      if (connects) await callAction(engine.target, "tool call", { tool: "whoami", account: await connectedAs(engine, browser, "ann"), input: {} });
      await replace(renamed);
      const replaced = (await assistantOf(engine.target, "work")).reply;
      await withdraw(renamed);
      return { replaced, withdrawn: (await assistantOf(engine.target, "work")).reply };
    };
    const seen = { replaced: { integrations: [shownAs("site", "Renamed site", "browserSession"), shownAs("taking", "Taking")] }, withdrawn: { integrations: [shownAs("taking", "Taking")] } };
    expect({ without: await seenOn(false), with: await seenOn(true) }).toEqual({ without: seen, with: seen });
  });
});
