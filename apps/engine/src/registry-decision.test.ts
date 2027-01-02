import { expect, test } from "bun:test";
import { type RegistryEntry, RecipeVersion, type SavedSignIn, signInDigest, type Withdrawal } from "@ownmcp.dev/format/registry";
import { Schema } from "effect";
import { siteRecipeWith, siteTextWith } from "../test/edited-recipe.ts";
import { integration } from "../test/platform-engine.ts";
import { decide, type Installed, type Offered } from "./registry-decision.ts";

type Edits = Parameters<typeof siteRecipeWith>[0];

const versionOf = Schema.decodeUnknownSync(RecipeVersion);

const entryOf = (version: string, edits: Edits = {}, sameId: ReadonlyArray<string> = []): RegistryEntry => ({ id: integration, version: versionOf(version), publisher: { id: "fixture", name: "Fixture" }, sameId, name: "Fixture site", logo: "<svg/>", recipe: siteTextWith(edits) });

const offered = (version: string, edits: Edits = {}, sameId: ReadonlyArray<string> = []): Offered => ({ entry: entryOf(version, edits, sameId), recipe: siteRecipeWith(edits) });

const unloadable = (version: string): Offered => ({ entry: entryOf(version), recipe: undefined });

const installed = (version: string, edits: Edits = {}, over: Partial<Installed> = {}): Installed => ({ ...offered(version, edits), line: 1, withdrawn: false, ...over });

const withdraws = (from: string, through = from): Withdrawal => ({ id: integration, from: versionOf(from), through: versionOf(through), reason: "It is wrong." });

const original = siteRecipeWith({});

const saved = (edits: Edits = {}): SavedSignIn => ({ origins: [...original.origins.keys()], digests: [signInDigest(siteRecipeWith(edits))] });

const otherRequest = { "operations.session.path": "/session/urn" };

const listed = signInDigest(original);

const moreTools = { "tools.who_else": { ...original.document.tools["whoami"], description: "Reads the account." } };

const none = { line: 1, installed: undefined, offered: undefined, withdrawn: [], accounts: [], mayReplace: true };

const outcomes: ReadonlyArray<readonly [string, Parameters<typeof decide>[0], ReturnType<typeof decide>]> = [
  ["an empty device and an entry that loads", { ...none, offered: offered("1.0.0") }, { installs: "offered", needsNewerApp: false }],
  ["an empty device and an entry that this app cannot load", { ...none, offered: unloadable("1.0.0") }, { needsNewerApp: true }],
  ["an account of an earlier build and an entry with its sign-in request", { ...none, offered: offered("1.0.0"), accounts: [saved()] }, { installs: "offered", needsNewerApp: false }],
  ["an account of an earlier build and an entry with another request", { ...none, offered: offered("1.0.0", otherRequest), accounts: [saved()] }, { needsNewerApp: true }],
  ["a higher version", { ...none, installed: installed("1.0.0"), offered: offered("1.0.1", moreTools), accounts: [saved()] }, { installs: "offered", needsNewerApp: false }],
  ["a higher version with another request and the old one in its list", { ...none, installed: installed("1.0.0"), offered: offered("1.0.1", otherRequest, [listed]), accounts: [saved()] }, { installs: "offered", needsNewerApp: false }],
  ["a higher version with another request, with an account", { ...none, installed: installed("1.0.0"), offered: offered("1.0.1", otherRequest), accounts: [saved()] }, { needsNewerApp: true }],
  ["a higher version without a tool, with an account", { ...none, installed: installed("1.0.0", moreTools), offered: offered("1.0.1"), accounts: [saved()] }, { needsNewerApp: true }],
  ["a higher version with both, without an account", { ...none, installed: installed("1.0.0", moreTools), offered: offered("1.0.1", otherRequest) }, { installs: "offered", needsNewerApp: false }],
  ["a higher version that this app cannot load", { ...none, installed: installed("1.0.0"), offered: unloadable("1.0.1") }, { needsNewerApp: true }],
  ["the same version with other bytes", { ...none, installed: installed("1.0.0"), offered: offered("1.0.0", moreTools) }, { needsNewerApp: false, ignored: "other bytes" }],
  ["the same version", { ...none, installed: installed("1.0.0"), offered: offered("1.0.0") }, { needsNewerApp: false }],
  ["a lower version", { ...none, installed: installed("1.10.0"), offered: offered("1.9.0") }, { needsNewerApp: false, ignored: "older" }],
  ["no entry", { ...none, installed: installed("1.0.0") }, { needsNewerApp: false }],
  ["a withdrawal and a lower version without a tool", { ...none, installed: installed("999.0.0", moreTools), offered: offered("1.0.4"), withdrawn: [withdraws("999.0.0")], accounts: [saved()] }, { installs: "offered", needsNewerApp: false }],
  ["a withdrawal and an entry with another request, with an account", { ...none, installed: installed("1.0.0"), offered: offered("1.0.4", otherRequest), withdrawn: [withdraws("1.0.0", "1.0.3")], accounts: [saved()] }, { needsNewerApp: true }],
  ["a withdrawal alone", { ...none, installed: installed("1.0.0"), withdrawn: [withdraws("1.0.0")] }, { needsNewerApp: false }],
  ["a withdrawal of the entry too", { ...none, installed: installed("1.0.0"), offered: offered("1.0.1"), withdrawn: [withdraws("1.0.0", "1.0.1")] }, { needsNewerApp: false }],
  ["a stored withdrawal that the file no longer names", { ...none, installed: installed("1.0.0", {}, { withdrawn: true }), offered: offered("1.0.0") }, { installs: "installed", needsNewerApp: false }],
  ["a recipe of a lower line and a lower version", { ...none, line: 2, installed: installed("999.0.0", moreTools), offered: offered("1.0.4"), accounts: [saved()] }, { installs: "offered", needsNewerApp: false }],
  ["a recipe of a lower line and an entry with another request", { ...none, line: 2, installed: installed("999.0.0"), offered: offered("1.0.4", otherRequest), accounts: [saved()] }, { needsNewerApp: true }],
  ["a recipe of a lower line without an entry", { ...none, line: 2, installed: installed("1.0.0") }, { needsNewerApp: false }],
  ["updates off and a higher version", { ...none, mayReplace: false, installed: installed("1.0.0"), offered: offered("1.0.1", moreTools), accounts: [saved()] }, { needsNewerApp: false, waits: true }],
  ["updates off and a higher version that needs a newer app", { ...none, mayReplace: false, installed: installed("1.0.0"), offered: offered("1.0.1", otherRequest), accounts: [saved()] }, { needsNewerApp: true }],
  ["updates off and an empty device", { ...none, mayReplace: false, offered: offered("1.0.0") }, { installs: "offered", needsNewerApp: false }],
  ["updates off and a withdrawal", { ...none, mayReplace: false, installed: installed("1.0.0"), offered: offered("1.0.1"), withdrawn: [withdraws("1.0.0")] }, { installs: "offered", needsNewerApp: false }],
  ["updates off and an installed recipe that this app cannot load", { ...none, mayReplace: false, installed: { ...installed("1.0.0"), recipe: undefined }, offered: offered("1.0.1") }, { installs: "offered", needsNewerApp: false }],
  ["updates off and a recipe of a lower line", { ...none, mayReplace: false, line: 2, installed: installed("1.0.0"), offered: offered("1.0.1") }, { installs: "offered", needsNewerApp: false }],
  ["updates off, a stored withdrawal that the file no longer names and a higher version", { ...none, mayReplace: false, installed: installed("1.0.0", {}, { withdrawn: true }), offered: offered("1.0.1") }, { installs: "installed", needsNewerApp: false, waits: true }],
];

test.each(outcomes)("%s", (_, question, decision) => {
  expect(decide(question)).toEqual(decision);
});

test("one account with another sign-in request is enough to keep the installed recipe, and a second origin is another site", () => {
  const question = { ...none, installed: installed("1.0.0"), offered: offered("1.0.1", moreTools) };
  const elsewhere = { ...saved(), origins: ["https://elsewhere.example"] };
  expect([[saved(), saved(otherRequest)], [saved(), elsewhere], [saved(), saved()]].map((accounts) => decide({ ...question, accounts }).installs)).toEqual([undefined, undefined, "offered"]);
});
