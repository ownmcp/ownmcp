import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { AccountList } from "@ownmcp/contracts/grant";
import { Effect, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureSite } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, decodeAttempts, grantedIn, joinedIn, startedAt } from "../test/registered-accounts.ts";
import { mirrorLayout } from "./mirror-layout.ts";

afterEach(closeAll);

const selectorsIn = (answer: unknown) => Schema.decodeUnknownSync(AccountList)(answer).accounts.map(({ selector }) => selector);

describe("account delete-data", () => {
  test("needs the right of limit set and a disconnected account, takes an erased account out of the list, keeps its attempts, and leaves an entry with the classes in activity device, but none for a class that is named twice", async () => {
    const root = scratch("delete-rights");
    const [writes = "", reads = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    grantedIn(root, { [writes]: "readWrite", [reads]: "read" });
    const { target } = await startedAt(root, () => Effect.succeed(site.executor));
    const { outcome } = await assistantAt(target);
    const erase = (account: string, classes: ReadonlyArray<string> = ["mirror"]) => outcome("ownmcp_account_delete_data", { account, classes });
    await outcome("send_message", { account: writes, conversation: "c-1", text: "hi", intentId: "i-1" });
    const repeated = await erase(writes, ["mirror", "mirror"]);
    const connected = await erase(writes);
    await callAction(target, "account disconnect", { account: writes });
    const denied = [await erase(reads), await erase("nobody")];
    const deleted = await erase(writes);
    const listed = selectorsIn(await callAction(target, "account list", {}));
    const attempt = await outcome("ownmcp_attempt_show", { tool: "send_message", account: writes, intentId: "i-1" });
    const again = [await erase(writes), await answerOf(actionOver(target, "account delete-data", { account: writes, classes: ["browser"] }))];
    const { attempts } = decodeAttempts(await callAction(target, "activity device", {}));
    expect({ repeated, connected, denied, deleted, listed, attempt, again }).toEqual({
      repeated: "InputInvalid",
      connected: "InputInvalid",
      denied: ["GrantDenied", "GrantDenied"],
      deleted: { account: writes, state: "erased", classes: [{ name: "mirror", result: "erased" }] },
      listed: [reads],
      attempt: expect.objectContaining({ state: "committed" }),
      again: ["GrantDenied", ["InputInvalid", ["/account"]]],
    });
    expect(attempts.flatMap((entry) => (entry.action === "account delete-data" ? [[entry.by.kind, entry.target, entry.asked, entry.outcome]] : [])).toReversed()).toEqual([
      ["assistant", writes, ["mirror"], { kind: "failed", error: "InputInvalid" }],
      ["assistant", reads, ["mirror"], { kind: "failed", error: "GrantDenied" }],
      ["assistant", "nobody", ["mirror"], { kind: "failed", error: "GrantDenied" }],
      ["assistant", writes, ["mirror"], { kind: "returned", state: "erased", held: [] }],
      ["assistant", writes, ["mirror"], { kind: "failed", error: "GrantDenied" }],
      ["owner", writes, ["browser"], { kind: "failed", error: "InputInvalid" }],
    ]);
  });

  test("an account whose last file cannot go is listed as deleting, takes no pause, resume, disconnect or call, and leaves the list with that file", async () => {
    const root = scratch("delete-held");
    const [account = "", other = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    grantedIn(root, { [account]: "readWrite", [other]: "read" });
    const { target, stateOf } = await startedAt(root, () => Effect.succeed(site.executor));
    const { outcome } = await assistantAt(target);
    const erase = () => outcome("ownmcp_account_delete_data", { account, classes: ["mirror"] });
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
});
