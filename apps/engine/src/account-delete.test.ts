import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { WritePage } from "@ownmcp.dev/contracts/attempt";
import { AccountList } from "@ownmcp.dev/contracts/grant";
import { Effect, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureSite, integration } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, decodeAttempts, grantedIn, joinedIn, startedAt, withLostIn } from "../test/registered-accounts.ts";
import { filledStoresIn, foldersIn, inFenceFile, keysIn } from "../test/saved-accounts.ts";
import { mirrorLayout, settingsFile } from "./mirror-layout.ts";
import { freshGrant, stdio } from "./profiles.ts";

afterEach(closeAll);

const decodeWrites = Schema.decodeUnknownSync(Schema.toType(WritePage));

const selectorsIn = (answer: unknown) => Schema.decodeUnknownSync(AccountList)(answer).accounts.map(({ selector }) => selector);

describe("account delete-data", () => {
  test("is no tool of an assistant with every right, which gets no answer by its name, and the data stays", async () => {
    const root = scratch("delete-assistant");
    const [account = ""] = await joinedIn(root, 1);
    writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [freshGrant(stdio("default"))] }));
    const { target, stateOf, stop } = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
    const { listed, outcome } = await assistantAt(target);
    const paused = await outcome("ownmcp_account_pause", { account });
    const disconnected = await outcome("ownmcp_account_disconnect", { account });
    const tools = (await listed()).filter((name) => name.startsWith("ownmcp_account_"));
    const deletion = await outcome("ownmcp_account_delete_data", { account, classes: ["mirror", "browser"] });
    const state = await stateOf(account);
    await stop();
    expect({ paused, disconnected, tools, deletion, state, left: { stores: filledStoresIn(root), keys: keysIn(root), people: inFenceFile(root, "SELECT account FROM identity") } }).toEqual({
      paused: { account, state: "paused" },
      disconnected: { account, state: "disconnected" },
      tools: ["ownmcp_account_connect", "ownmcp_account_disconnect", "ownmcp_account_label", "ownmcp_account_list", "ownmcp_account_pause", "ownmcp_account_resume"],
      deletion: -32602,
      state: "disconnected",
      left: { stores: [account], keys: [account], people: [[account]] },
    });
  });

  test("needs a disconnected account, takes an erased account out of the list, keeps its writes with their site, says that an earlier intent id may have been sent, and leaves an entry with the classes in activity device, but none for a class that is named twice", async () => {
    const root = scratch("delete-owner");
    const [gone = "", left = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [freshGrant(stdio("default"))] }));
    const { target } = await startedAt(root, () => Effect.succeed(site.executor));
    const { outcome } = await assistantAt(target);
    const erase = (account: string, classes: ReadonlyArray<string> = ["mirror"]) => answerOf(actionOver(target, "account delete-data", { account, classes }));
    await outcome("send_message", { account: gone, conversation: "c-1", text: "hi", intentId: "i-1" });
    const repeated = await erase(gone, ["mirror", "mirror"]);
    const connected = await erase(gone);
    await callAction(target, "account disconnect", { account: gone });
    const unknown = await erase("nobody");
    const deleted = await erase(gone);
    const listed = selectorsIn(await callAction(target, "account list", {}));
    const shown = (account: string) => outcome("ownmcp_attempt_show", { tool: "send_message", account, intentId: "i-1" });
    const attempt = { gone: await shown(gone), left: await shown(left) };
    const kept = decodeWrites(await callAction(target, "activity writes", { account: gone })).writes.map(({ tool, account, integration: site, state }) => ({ tool, account, site, state }));
    const again = await erase(gone, ["browser"]);
    const { attempts } = decodeAttempts(await callAction(target, "activity device", {}));
    const refused = ["InputInvalid", ["/account"]];
    expect({ repeated, connected, unknown, deleted, listed, attempt, kept, again }).toEqual({
      repeated: ["InputInvalid", ["/classes"]],
      connected: refused,
      unknown: refused,
      deleted: { account: gone, state: "erased", classes: [{ name: "mirror", result: "erased" }] },
      listed: [left],
      attempt: { gone: { state: "absent", journalSince: expect.any(String) }, left: { state: "absent" } },
      kept: [{ tool: "send_message", account: gone, site: integration, state: "committed" }],
      again: refused,
    });
    expect(attempts.flatMap((entry) => (entry.action === "account delete-data" ? [[entry.by.kind, entry.target, entry.asked, entry.outcome]] : [])).toReversed()).toEqual([
      ["owner", gone, ["mirror"], { kind: "failed", error: "InputInvalid" }],
      ["owner", "nobody", ["mirror"], { kind: "failed", error: "InputInvalid" }],
      ["owner", gone, ["mirror"], { kind: "returned", state: "erased", held: [] }],
      ["owner", gone, ["browser"], { kind: "failed", error: "InputInvalid" }],
    ]);
  });

  test("the deletion of one account leaves the files that storage renew put aside, and they go with the last account", async () => {
    const root = scratch("delete-aside");
    const [first = "", last = ""] = await joinedIn(root, 2);
    const { target } = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
    const aside = `${settingsFile(root)}.2026-12-24T19-30-00Z.lost`;
    writeFileSync(aside, "the settings of both accounts");
    const seen = [];
    for (const account of [first, last]) {
      await callAction(target, "account disconnect", { account });
      const { state } = Object(await callAction(target, "account delete-data", { account, classes: ["mirror", "browser"] }));
      seen.push([state, existsSync(aside)]);
    }
    expect(seen).toEqual([["erased", true], ["erased", false]]);
  });

  test("an account whose last file cannot go is listed as deleting, takes no pause, resume, disconnect or call, and leaves the list with that file", async () => {
    const root = scratch("delete-held");
    const [account = "", other = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    grantedIn(root, { [account]: "readWrite", [other]: "read" });
    const { target, stateOf } = await startedAt(root, () => Effect.succeed(site.executor));
    const { outcome } = await assistantAt(target);
    const erase = () => answerOf(actionOver(target, "account delete-data", { account, classes: ["mirror"] }));
    const stuck = `${mirrorLayout(root).fileOf(account, "g1")}-journal`;
    await callAction(target, "account disconnect", { account });
    mkdirSync(path.join(stuck, "inner"), { recursive: true });
    const held = await erase();
    const listed = await stateOf(account);
    const changes = [await answerOf(actionOver(target, "account pause", { account })), await answerOf(actionOver(target, "account resume", { account })), await answerOf(actionOver(target, "account disconnect", { account }))];
    const send = () => outcome("send_message", { account, conversation: "c-1", text: "hi", intentId: "i-1" });
    const call = await send();
    rmSync(stuck, { recursive: true });
    const deleted = await erase();
    const gone = await send();
    expect({ held, listed, changes, call, deleted, gone, left: selectorsIn(await callAction(target, "account list", {})) }).toEqual({
      held: { account, state: "deleting", classes: [{ name: "mirror", result: "held", cause: "fileError" }] },
      listed: "deleting",
      changes: [1, 2, 3].map(() => ["InputInvalid", ["/account"]]),
      call: "AccountDisconnected",
      deleted: { account, state: "erased", classes: [{ name: "mirror", result: "erased" }] },
      gone: "GrantDenied",
      left: [other],
    });
  });

  test("an account whose integration is not installed refuses while it is connected, loses its store, key, folder and row once it is disconnected, and leaves the other account whole", async () => {
    const root = scratch("delete-without-recipe");
    const { kept, lost } = await withLostIn(root);
    for (const account of [kept, lost]) {
      const folder = accountLayout(root, String(inFenceFile(root, `SELECT folder FROM identity WHERE account = '${account}'`)[0]?.[0])).root;
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, "profile"), account);
    }
    const held = () => ({ stores: filledStoresIn(root).toSorted(), keys: keysIn(root), folders: foldersIn(root).toSorted(), people: inFenceFile(root, "SELECT account FROM identity ORDER BY account").flat() });
    const before = held();
    const { target, stop } = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
    const erase = () => answerOf(actionOver(target, "account delete-data", { account: lost, classes: ["mirror", "browser"] }));
    const connected = await erase();
    await callAction(target, "account disconnect", { account: lost });
    const deleted = await erase();
    const listed = selectorsIn(await callAction(target, "account list", {}));
    await stop();
    const all = (accounts: Array<string>) => ({ stores: accounts, keys: accounts, folders: accounts, people: accounts });
    expect({ before, connected, deleted, listed, after: held() }).toEqual({
      before: all([kept, lost].toSorted()),
      connected: ["InputInvalid", ["/account"]],
      deleted: { account: lost, state: "erased", classes: ["mirror", "browser"].map((name) => ({ name, result: "erased" })) },
      listed: [kept],
      after: all([kept]),
    });
  });
});
